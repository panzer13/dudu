import { T } from '../strings.js';
import { conversationTitle } from '../../../conversation-search.mjs';
import { markParts } from '../search/search-model.js';

export { conversationTitle };

export function Marked({ text, words }) {
  return <>{markParts(text, words).map((part, index) => (part.hit ? <mark key={index} className="bg-transparent font-medium text-ring">{part.text}</mark> : part.text))}</>;
}

/** The issue a conversation entry stands for, with the entry's own state laid over it; 嘟嘟's own conversation has no issue and is made one here. */
export const issueOf = entry => entry.issue ? {
  ...entry.issue, pinned: entry.pinned, sessionState: entry.sessionState, receivedAt: entry.receivedAt,
} : { id: 'assistant', title: T.brand, agent: 'dudu', session: 'assistant', pinned: entry.pinned };

/**
 * A sub-issue's title under its parent's, the phones' rule (`BoardConversationTitle`; owner, 2026-11-23: 「父事项这里太长了，缩短一点，我都看不到标题了」): its own
 * title comes first, and the parent gives way down to about 48px, at most 128px when there is room. `mark(text)` is how the title's own words are drawn (the search page marks the words it found).
 */
export function ConversationTitle({ issue, className = 'dudu-conversation-row-title-text', words, mark }) {
  const terms = issue.parent && words ? words.flatMap(word => word.split('#')).filter(Boolean) : words;
  const render = text => mark ? mark(text, terms) : terms?.length ? <Marked text={text} words={terms} /> : text;
  return <span className={`flex min-w-0 items-center ${className}`} title={conversationTitle(issue)}>
    {issue.parent && <><span className="max-w-32 min-w-0 shrink-[1000] truncate text-[#96989d]">{render(issue.parent.title)}</span><span className="shrink-0 text-[#96989d]">#</span></>}
    <span className={issue.parent ? 'min-w-0 max-w-[max(calc(100%_-_3.5rem),calc(50%_-_0.3em))] truncate' : 'min-w-0 truncate'}>{render(issue.title)}</span>
  </span>;
}

export function IssueHeading({ issue }) {
  return <>{issue.ref && <span className="mr-1 shrink-0">{issue.ref}</span>}<ConversationTitle issue={issue} className="" /></>;
}
