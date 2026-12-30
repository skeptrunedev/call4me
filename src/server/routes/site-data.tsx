import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { origin, stripeFor, type AppEnv } from '../lib/context';
import { messengerFor } from '../lib/messaging';
import { blog as blogService } from '../services/blog';
import { usage as usageTotals } from '../lib/usage-cache';
import { supporters } from '../services/supporters';
import { BlogComments } from '../views/blog';
import { posts } from './blog';
import { errorText } from '../lib/errors';
import { cachedDatabase } from '../lib/db';

/** Mounted under /blog as well so existing reader and D1 bookmark cookies reach it. */
export const siteData = new Hono<AppEnv>();

siteData.get('/', async (c) => {
  c.header('cache-control', 'private, no-store');
  c.header('vary', 'Cookie');
  const slug = c.req.query('post');
  const blogRequested = Boolean(slug) || c.req.path.startsWith('/blog/');
  const all = blogRequested ? posts() : [];
  if (slug !== undefined && !all.some((p) => p.slug === slug)) return c.json({ error: 'no such post' }, 404);
  const account = c.get('account');
  const bookmark = getCookie(c, 'cb_d1');
  try {
    const db = c.env.DB.withSession(bookmark && /^[0-9a-f-]{8,200}$/i.test(bookmark) ? bookmark : 'first-unconstrained');
    if (!blogRequested) {
      const [usage, countries] = await Promise.all([
        usageTotals(db, c.req.url, c.executionCtx),
        cachedDatabase(c.env).prepare('SELECT COUNT(*) AS total FROM number_offers WHERE available = 1').first<{ total: number }>(),
      ]);
      return c.json({ signedIn: Boolean(account), callCount: usage.calls, minutes: usage.minutes, availableCountries: countries?.total ?? 0 });
    }
    const service = blogService(db, messengerFor(c.env), origin(c));
    const cachedService = blogService(cachedDatabase(c.env), messengerFor(c.env), origin(c));
    const reader = getCookie(c, 'cb_reader');
    const [usage, engagement, comments, liked, supporter] = await Promise.all([
      usageTotals(db, c.req.url, c.executionCtx),
      cachedService.engagement(all.map((p) => p.slug)),
      slug ? service.comments(slug) : [],
      slug && reader && /^[0-9a-f]{32}$/.test(reader) ? service.liked(slug, reader) : false,
      slug && account ? supporters(c.env.DB, stripeFor(c), c.env).isSupporter(account.id) : false,
    ]);
    return c.json({
      signedIn: Boolean(account),
      callCount: usage.calls,
      minutes: usage.minutes,
      engagement: Object.fromEntries(engagement),
      ...(slug ? { post: { slug, liked, supporter, commentsHtml: String(<BlogComments comments={comments} />) } } : {}),
    });
  } catch (error) {
    console.error('site data failed', errorText(error));
    return c.json({ error: 'Live information could not be loaded. Please retry.' }, 503);
  }
});
