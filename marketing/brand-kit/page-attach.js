// Attach a brand-kit visual on ANY site, even when its CSP blocks fetch (X, TikTok, Bluesky, Substack...).
// 1. Locally: node marketing/brand-kit/render.js flow spec.json /tmp/f.json --fragment   (a ~5 KB JSON {w,h,html})
// 2. In the signed-in tab, run via javascript_tool (REPL, top-level await OK):
//      <paste this file>  then:  await tgAttach(<fragment JSON>, 'name.png')
// It rasterises the fragment in-page (SVG foreignObject -> canvas -> PNG), then sets the page's
// first <input type=file> (or pass a selector) and fires 'change'. No network, no clipboard, no OS dialog.
window.tgPng = async ({ w, h, html }) => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><foreignObject width="100%" height="100%"><div xmlns="http://www.w3.org/1999/xhtml">${html}</div></foreignObject></svg>`;
  const img = new Image(); img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg); await img.decode();
  const c = document.createElement('canvas'); c.width = w; c.height = h; c.getContext('2d').drawImage(img, 0, 0);
  return new Promise((r) => c.toBlob(r, 'image/png'));
};
window.tgAttach = async (frag, name = 'visual.png', selector = 'input[type=file]') => {
  const b = await window.tgPng(frag); const dt = new DataTransfer(); dt.items.add(new File([b], name, { type: 'image/png' }));
  const i = document.querySelector(selector); i.files = dt.files; i.dispatchEvent(new Event('change', { bubbles: true })); return b.size;
};
