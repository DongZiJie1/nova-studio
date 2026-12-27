// A shared 24-unit grid keeps the silhouettes legible in the sidebar and header.
const marks = {
  wechat: (
    <>
      <path opacity=".64" d="M11 6Q7 3 1.5 4.5V19Q7 17.5 11 20.5Z" />
      <path d="M13 6Q17 3 22.5 4.5V19Q17 17.5 13 20.5Z" />
      <path fill="currentColor" d="M16 4.6q2-.65 4-.55V12l-2-1.6-2 2Z" />
    </>
  ),
  todos: (
    <>
      <rect x="3" y="4.5" width="18" height="17" rx="4" />
      <path stroke="currentColor" strokeWidth="2.3" fill="none" d="m7.7 13 3 3.1 5.8-6" />
      <path stroke="white" strokeWidth="2.6" opacity=".72" d="M8 2.5V6m8-3.5V6" />
    </>
  ),
  chat: (
    <>
      <path opacity=".57" d="M8 13a5 5 0 0 1 5-5h4a5.5 5.5 0 0 1 4 9.3l.7 4.3-5-2.3H13a5 5 0 0 1-5-5Z" />
      <path d="M8 2.7h4a6.4 6.4 0 0 1 0 12.8H9L3 19l.9-5A6.4 6.4 0 0 1 8 2.7Z" />
      <path stroke="currentColor" strokeWidth="2.2" d="M6.6 9h.1m3.3 0h.1m3.3 0h.1" />
    </>
  ),
  release: (
    <>
      <path opacity=".55" d="m3 11 10-9h7v8L9 21l-6-6Z" />
      <path fillRule="evenodd" d="M4 12 13 3h7q2 0 2 2v7l-9 9q-1.5 1.5-3 0l-6-6q-1.5-1.5 0-3ZM18.5 8a1.7 1.7 0 1 0-3.4 0 1.7 1.7 0 1 0 3.4 0Z" />
      <path stroke="currentColor" strokeWidth="1.8" fill="none" d="m8 13 3 3 3-6" />
    </>
  ),
  reflection: (
    <>
      <path d="M11 2.5A9.7 9.7 0 1 0 21.5 14 8.1 8.1 0 0 1 11 2.5Z" />
      <path d="M17 1.5Q17.6 6 22 6.5 17.6 7 17 11.5 16.4 7 12 6.5 16.4 6 17 1.5" />
    </>
  ),
  editor: (
    <>
      <rect opacity=".56" x="2" y="3" width="15" height="18" rx="3" />
      <path stroke="white" strokeWidth="1.7" d="M6 8h5m-5 4h2" />
      <path stroke="currentColor" strokeWidth="1.4" d="m9 16 10-10q1.5-1.5 3 0t0 3L12 19l-4 1Z" />
    </>
  ),
};

type BotId = keyof typeof marks;

export function BotIcon({ id }: { id: BotId }) {
  return (
    <span className={`bot-icon bot-icon-${id}`} aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="white" strokeLinecap="round" strokeLinejoin="round">
        {marks[id]}
      </svg>
    </span>
  );
}
