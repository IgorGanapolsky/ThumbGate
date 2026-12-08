// Live plain-text copy of the ThumbGate Project Brief Google Doc at a stable URL, for agents whose fetch tool
// cannot open docs.google.com (Linear's agent). The doc is shared "anyone with the link"; this function reads its
// public text export on every request, so the copy is always current. Only the one configured doc is ever fetched.
const DOC_ID = process.env.PROJECT_BRIEF_DOC_ID || '1BvzwiZLbrcOeh8K01mbtpuWpYkTlkUGfS4CbFOW6uOA';

export default async () => {
  try {
    const res = await fetch(`https://docs.google.com/document/d/${DOC_ID}/export?format=txt`, { redirect: 'follow' });
    if (!res.ok) return new Response(`project brief unavailable (${res.status})`, { status: 502 });
    const text = await res.text();
    return new Response(text, { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
  } catch (err) {
    return new Response(`project brief fetch failed: ${err.message}`, { status: 502 });
  }
};

export const config = { path: '/hooks/project-brief' };
