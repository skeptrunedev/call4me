import type { FC } from 'hono/jsx';
import type { CallFormDraft } from '../lib/call-form';

export interface CallFormCategory {
  slug: string;
  name: string;
  examples: string;
}

/** The manual call form, shown on the account page and on call4me for Instinct. */
export const CallForm: FC<{
  categories: CallFormCategory[];
  action: string;
  draft?: CallFormDraft;
  error?: string;
  submitLabel?: string;
}> = ({ categories, action, draft, error, submitLabel = 'place call' }) => (
  <>
    {error && <p class="err">{error}</p>}
    <form method="post" action={action}>
      <label for="call-to">business phone number</label>
      <input id="call-to" name="to" type="tel" placeholder="+1 415 555 0123" value={draft?.to ?? ''} required />
      <label for="call-business">business name</label>
      <input id="call-business" name="business" type="text" placeholder="Nopa" value={draft?.business ?? ''} required />
      <label for="call-goal">what the call should do</label>
      <textarea id="call-goal" name="goal" rows={3} placeholder="Ask whether they have a table for 4 tomorrow around 7pm under Khami." required>
        {draft?.goal ?? ''}
      </textarea>
      <label for="call-category">kind of call</label>
      <select id="call-category" name="category" required>
        {categories.map((cat) => (
          <option value={cat.slug} selected={draft?.category === cat.slug}>
            {cat.slug} — {cat.name}
          </option>
        ))}
      </select>
      <label for="call-details">details (optional)</label>
      <textarea id="call-details" name="details" rows={4} placeholder={'one key: value per line, or JSON, e.g.\nparty_size: 4\ndate: 2026-12-22'}>
        {draft?.details ?? ''}
      </textarea>
      <p class="small muted">the kind of call decides which details it needs. the page says what is missing when call4me answers "Not calling yet".</p>
      <label for="call-facts">other facts the caller may share (optional)</label>
      <textarea id="call-facts" name="facts" rows={2} placeholder="anything else it should know or say">
        {draft?.facts ?? ''}
      </textarea>
      <label for="call-flexibility">what the caller may accept without asking (optional)</label>
      <textarea id="call-flexibility" name="flexibility" rows={2} placeholder="any time 6:30-8pm, a different day this week is fine">
        {draft?.flexibility ?? ''}
      </textarea>
      <button type="submit">{submitLabel}</button>
    </form>
  </>
);
