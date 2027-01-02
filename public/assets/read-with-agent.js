(function initReadWithYourAgent() {
  var root = document.getElementById('read-with-your-agent');
  if (!root) return;
  var pageUrl = root.getAttribute('data-rwa-url') || (typeof location !== 'undefined' ? location.href : '');
  var qBtns = root.querySelectorAll('[data-rwa-q]');
  var chatgptLink = document.getElementById('rwa-chatgpt');
  var claudeLink = document.getElementById('rwa-claude');
  var perplexityLink = document.getElementById('rwa-perplexity');
  var copyBtn = document.getElementById('rwa-copy');
  var selectedPrompt = '';

  function buildPrompt(question) {
    return 'Read ' + pageUrl + ' and answer concisely with concrete engineering tradeoffs: ' + question;
  }

  function selectQuestion(btn) {
    qBtns.forEach(function (b) { b.setAttribute('aria-pressed', b === btn ? 'true' : 'false'); });
    selectedPrompt = buildPrompt(btn.textContent.trim());
    var encoded = encodeURIComponent(selectedPrompt);
    if (chatgptLink) chatgptLink.href = 'https://chatgpt.com/?q=' + encoded;
    if (claudeLink) claudeLink.href = 'https://claude.ai/new?q=' + encoded;
    if (perplexityLink) perplexityLink.href = 'https://www.perplexity.ai/search?q=' + encoded;
  }

  if (qBtns.length) {
    qBtns.forEach(function (b) {
      b.addEventListener('click', function () { selectQuestion(b); });
    });
    selectQuestion(qBtns[0]);
  }

  if (copyBtn) {
    copyBtn.addEventListener('click', function () {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(selectedPrompt).then(function () {
          copyBtn.textContent = 'Copied! Paste into Gemini or any AI';
          setTimeout(function () { copyBtn.textContent = 'Copy prompt for Gemini / any AI'; }, 1800);
        }).catch(function () {
          copyBtn.textContent = 'Copy failed — select a prompt above';
        });
      }
    });
  }
})();
