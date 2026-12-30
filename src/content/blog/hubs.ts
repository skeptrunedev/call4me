import { COMPANIES } from '../companies';

/**
 * Topic hubs for the blog. Each post links to the hub for its cluster, and the blog index
 * links all three, so crawlers and readers can move between related posts and the datasets,
 * task pages and picked pages without dead ends.
 */
export interface BlogHub {
  key: 'customer-service' | 'ai-agents' | 'bills';
  title: string;
  href: string;
  description: string;
  links: { href: string; label: string }[];
}

export const BLOG_HUBS: BlogHub[] = [
  {
    key: 'customer-service',
    title: 'Customer service numbers and measured hold times',
    href: '/companies',
    description: 'Real recorded calls to 86+ customer service lines, with phone trees, outcomes, measured hold times and transcripts.',
    links: [
      { href: '/companies', label: 'customer service numbers we called' },
      { href: '/hold-times', label: 'measured hold times by company' },
      { href: '/call-customer-service', label: 'an AI that calls customer service for you' },
    ],
  },
  {
    key: 'ai-agents',
    title: 'Make phone calls from your AI agent',
    href: '/blog/phone-calling-mcp-comparison',
    description: 'Setup guides for Claude Code, Codex, ChatGPT, Claude Desktop, Cursor, Gemini, Grok, Muse and other MCP clients, plus the phone calling MCP comparison.',
    links: [
      { href: '/mcp', label: 'install the MCP server' },
      { href: '/blog/phone-calling-mcp-comparison', label: 'compare phone calling MCP servers' },
      { href: '/ai-call-assistant', label: 'what the AI call assistant does' },
    ],
  },
  {
    key: 'bills',
    title: 'Cancel subscriptions and lower bills by phone',
    href: '/cancel-subscription',
    description: 'What companies say when an AI calls to cancel a subscription, lower a bill or negotiate a hospital bill.',
    links: [
      { href: '/cancel-subscription', label: 'an AI that cancels subscriptions' },
      { href: '/negotiate-bills', label: 'AI bill negotiation' },
      { href: '/hold-times', label: 'measured hold times by company' },
    ],
  },
];

const COMPANY_SLUGS = new Set(COMPANIES.map((c) => c.slug));

/** The one primary hub for a post, or null when it is outside the three clusters. */
export function hubForPost(post: { slug: string; title: string; tags: string[] }): BlogHub | null {
  const tags = new Set(post.tags.map((t) => t.toLowerCase()));
  if (/^cancel-|^how-to-cancel-|^how-to-lower-|^how-to-negotiate-|negotiate-bills/.test(post.slug) || tags.has('cancel subscription')) {
    return BLOG_HUBS.find((h) => h.key === 'bills') ?? null;
  }
  if (
    /-phone-calls$|(^|-)mcp|claude|codex|chatgpt|cursor|gemini|grok|muse|instinct|openclaw|perplexity|n8n|goose|cline|devin|copilot|ai-agent|phone-calling/.test(post.slug) ||
    ['mcp', 'claude code', 'codex', 'ai agents', 'grok', 'meta muse'].some((t) => tags.has(t))
  ) {
    return BLOG_HUBS.find((h) => h.key === 'ai-agents') ?? null;
  }
  if (
    COMPANY_SLUGS.has(post.slug) ||
    /customer-service|phone-number|how-long-to-reach-a-human/.test(post.slug) ||
    tags.has('customer service') ||
    tags.has('phone numbers')
  ) {
    return BLOG_HUBS.find((h) => h.key === 'customer-service') ?? null;
  }
  return null;
}
