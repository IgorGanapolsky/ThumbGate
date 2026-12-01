// ThumbGate article enhancements: reading-progress bar and current-section label.
// Posts read fine without this script (docs/BLOG_STYLE_GUIDE.md).
(function () {
  'use strict';
  var bar = document.querySelector('.progress');
  var label = document.querySelector('.section-now');
  var sections = Array.prototype.slice.call(document.querySelectorAll('.post section[id] > h2'));
  var tocLinks = {};
  Array.prototype.forEach.call(document.querySelectorAll('.toc a[href^="#"]'), function (a) {
    tocLinks[a.getAttribute('href').slice(1)] = a;
  });
  var ticking = false;

  function update() {
    ticking = false;
    var doc = document.documentElement;
    var max = doc.scrollHeight - window.innerHeight;
    if (bar) bar.style.width = (max > 0 ? Math.min(100, (window.scrollY / max) * 100) : 0) + '%';
    var current = null;
    for (var i = 0; i < sections.length; i++) {
      if (sections[i].getBoundingClientRect().top < 120) current = sections[i];
    }
    var id = current ? current.parentElement.id : '';
    if (label) {
      label.textContent = current ? current.textContent : '';
      label.classList.toggle('on', Boolean(current));
    }
    Object.keys(tocLinks).forEach(function (key) {
      tocLinks[key].classList.toggle('active', key === id);
    });
  }

  window.addEventListener('scroll', function () {
    if (!ticking) { ticking = true; window.requestAnimationFrame(update); }
  }, { passive: true });
  window.addEventListener('resize', update);
  update();
})();
