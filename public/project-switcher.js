(function () {
  'use strict';
  var selected = new URL(window.location.href).searchParams.get('project');
  var explicit = selected !== null;
  if (selected === 'all') selected = null;
  var selectedDir = selected ? new URL(window.location.href).searchParams.get('projectDir') : null;
  var loading = null;
  // The folder this page was opened for, if the URL names one; the server judges that folder (else its own).
  var pageDir = new URL(window.location.href).searchParams.get('projectDir');
  var folderQuery = pageDir ? '?projectDir=' + encodeURIComponent(pageDir) : '';
  function url(input) {
    var target = new URL(input, window.location.origin);
    if (target.origin !== window.location.origin) return target.href;
    if (selected) target.searchParams.set('project', selected);
    if (selected && selectedDir) target.searchParams.set('projectDir', selectedDir);
    return target.pathname + target.search + target.hash;
  }
  var STYLE = '#projectCards{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:12px;margin-top:12px}'
    + '#projectCards .pc{display:flex;flex-direction:column;gap:10px;min-width:0;padding:14px;border:1px solid var(--border,#444);border-radius:10px;color:inherit;text-decoration:none;background:var(--bg-raised,#18181b)}'
    + '#projectCards .pc:hover,#projectCards .pc:focus-visible{border-color:var(--cyan,#22d3ee)}'
    + '.pc-name{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:15px;font-weight:600}'
    + '.pc-stats{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin:0}'
    + '.pc-stat{min-width:0}.pc-stat dd{margin:0;font-size:18px;font-weight:700;font-variant-numeric:tabular-nums}'
    + '.pc-stat dt{font-size:11px;color:var(--text-muted,#a1a1aa);text-transform:uppercase;letter-spacing:.04em}'
    + '.pc-when{font-size:12px;color:var(--text-muted,#a1a1aa)}'
    + '#projectEmpty{margin-top:12px;font-size:13px;color:var(--text-muted,#a1a1aa)}#projectEmpty summary{cursor:pointer}'
    + '#projectEmpty ul{margin:8px 0 0;padding-left:18px}';
  function mount() {
    if (document.getElementById('projectSwitcher')) return;
    var style = document.createElement('style'); style.textContent = STYLE; document.head.appendChild(style);
    var container = document.createElement('section');
    container.id = 'projectOverview';
    container.className = 'container';
    container.style.cssText = 'padding-top:12px;padding-bottom:12px';
    var bar = document.createElement('div'); bar.style.cssText = 'display:flex;align-items:center;gap:12px;flex-wrap:wrap';
    var label = document.createElement('label');
    label.htmlFor = 'projectSwitcher'; label.textContent = 'Project'; label.style.cssText = 'font-weight:600';
    var select = document.createElement('select');
    select.id = 'projectSwitcher'; select.style.cssText = 'padding:8px;min-width:260px;max-width:100%;background:var(--bg-raised,#18181b);color:var(--text,#fafafa);border:1px solid var(--border,#444);border-radius:6px';
    var all = document.createElement('option'); all.value = ''; all.textContent = 'All projects'; select.appendChild(all);
    if (selected) { var pending = document.createElement('option'); pending.value = selected; pending.textContent = selectedDir ? selectedDir.split('/').filter(Boolean).pop() : 'Loading project…'; select.appendChild(pending); select.value = selected; }
    select.addEventListener('change', function () { var next = new URL(window.location.href); next.searchParams.delete('projectDir'); next.searchParams.set('project', select.value || 'all'); window.location.assign(next.href); });
    var status = document.createElement('span'); status.id = 'projectStatus'; status.setAttribute('role', 'status'); status.style.cssText = 'color:var(--text-muted,#a1a1aa)';
    var cards = document.createElement('div'); cards.id = 'projectCards';
    var sharedGates = document.createElement('p'); sharedGates.id = 'projectGlobalGates'; sharedGates.style.cssText = 'margin:8px 0 0;color:var(--text-muted,#a1a1aa);font-size:13px';
    bar.append(label, select, status);
    var empty = document.createElement('details'); empty.id = 'projectEmpty'; empty.hidden = true;
    container.append(bar, sharedGates, cards, empty);
    // The dashboard's top bar is a <nav class="app-top-nav">, not a <header>: anchor under it so the switcher never lands above the site nav.
    var anchor = document.querySelector('.app-top-nav') || document.querySelector('header');
    if (anchor) anchor.after(container); else document.body.prepend(container);
  }
  function hasActivity(project) {
    if (project.empty === true) return false;
    var c = project.counts || {};
    return Boolean(c.feedback || c.lessons || c.gates || c.blocks || c.warns || c.toolCalls || c.agents);
  }
  // A real project is one identified by its git remote (repo_ key). Legacy, local and unassigned identities are leftovers.
  function isRealProject(project) { return /^repo_/.test(project.projectKey || ''); }
  function displayName(project) {
    if (project.projectKey === selected && selectedDir) return selectedDir.split('/').filter(Boolean).pop();
    return String(project.projectName || '').split('/').pop();
  }
  // Only counts that are above zero get a tile: "0 feedback" on a project card read as broken next to the account's real thumbs.
  var TILES = [['blocks', 'Blocked'], ['warns', 'Warned'], ['toolCalls', 'Tool calls'], ['feedback', 'Feedback'], ['lessons', 'Lessons'], ['gates', 'Gates'], ['agents', 'Agents']];
  function projectCard(project) {
    var card = document.createElement('a'); card.className = 'pc'; card.href = '?project=' + encodeURIComponent(project.projectKey);
    var title = document.createElement('strong'); title.className = 'pc-name'; title.textContent = project.projectName; title.title = project.projectName;
    var stats = document.createElement('dl'); stats.className = 'pc-stats';
    var c = project.counts || {};
    TILES.forEach(function (tile) {
      if (!c[tile[0]]) return;
      var box = document.createElement('div'); box.className = 'pc-stat'; box.dataset.stat = tile[0];
      var label = document.createElement('dt'); label.textContent = tile[1];
      var value = document.createElement('dd'); value.textContent = String(c[tile[0]]);
      box.append(label, value); stats.appendChild(box);
    });
    var when = document.createElement('span'); when.className = 'pc-when';
    when.textContent = project.lastActivity ? 'Last activity ' + new Date(project.lastActivity).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'No recorded activity';
    card.append(title, stats, when);
    return card;
  }
  function refresh(headers) {
    mount();
    if (loading) return loading;
    loading = fetch('/v1/projects' + folderQuery, { credentials: 'include', headers: headers || {} }).then(function (response) { if (!response.ok) throw new Error('Projects unavailable'); return response.json(); }).then(function (data) {
      var select = document.getElementById('projectSwitcher');
      while (select.options.length > 1) select.remove(1);
      var projects = Array.isArray(data.projects) ? data.projects : [];
      // A link that names a project with nothing recorded (an old link, a folder with no git remote) opened an empty
      // dashboard with 0 feedback and an empty DPO export while real projects had data. Move to the most recent
      // project that has activity, else All projects. A real (repo_) project the catalog knows stays put.
      var selectedEntry = selected ? projects.find(function (project) { return project.projectKey === selected; }) : null;
      var emptyLink = selected && (!selectedEntry || (!isRealProject(selectedEntry) && !hasActivity(selectedEntry)));
      if (emptyLink) {
        var withData = projects.filter(function (project) { return isRealProject(project) && hasActivity(project) && project.lastActivity; }).sort(function (a, b) { return new Date(b.lastActivity) - new Date(a.lastActivity); })[0];
        var moved = new URL(window.location.href);
        moved.searchParams.delete('projectDir');
        moved.searchParams.set('project', withData ? withData.projectKey : 'all');
        moved.searchParams.set('moved', 'empty');
        window.location.replace(moved.href);
        return;
      }
      if (selected && !projects.some(function (project) { return project.projectKey === selected; })) projects.push({ projectKey: selected, projectName: selectedDir ? selectedDir.split('/').filter(Boolean).pop() : 'Project with no recorded activity', counts: {} });
      // Leftover identities with nothing recorded are not worth a pick: hide them and say how many.
      // A bare dashboard URL opens on a project; "All projects" is an explicit pick (project=all).
      // A folder with no git remote (for example ~/workspace) is not a project: stay on All projects instead of jumping to the most recent one.
      var nonProject = data.projectDirIsProject === false;
      var inNonProject = nonProject && !explicit;
      if (!explicit && !inNonProject) {
        var recent = projects.filter(function (project) { return isRealProject(project) && project.lastActivity; }).sort(function (a, b) { return new Date(b.lastActivity) - new Date(a.lastActivity); })[0];
        if (recent) { var next = new URL(window.location.href); next.searchParams.set('project', recent.projectKey); if (data.projectDir) next.searchParams.set('projectDir', data.projectDir); window.location.replace(next.href); return; }
      }
      // Only the selected project and other real projects with feedback are offered; legacy, local and unassigned identities are not.
      // Exception: when the server has no git-remote project at all (an npm install run outside a checkout names its
      // projects by folder), the page would be empty, so offer the local and legacy ones that have recorded activity.
      var anyReal = projects.some(isRealProject);
      var shown = projects.filter(function (project) { return project.projectKey === selected || isRealProject(project) || (!anyReal && project.projectKey !== 'unassigned' && hasActivity(project)); });
      shown.forEach(function (project) { var option = document.createElement('option'); option.value = project.projectKey; option.textContent = displayName(project); select.appendChild(option); });
      select.value = selected || '';
      var current = projects.find(function (project) { return project.projectKey === selected; });
      var where = selectedDir ? selectedDir.replace(/^\/Users\/[^/]+/, '~') : '';
      var folder = nonProject && data.projectDir ? String(data.projectDir).replace(/^\/Users\/[^/]+/, '~') : '';
      var movedNote = new URL(window.location.href).searchParams.get('moved') === 'empty' ? 'The link named a project with nothing recorded, so the dashboard moved to where your data is. ' : '';
      document.getElementById('projectStatus').textContent = movedNote + (current ? displayName(current) + (where ? ' · ' + where : '') : folder ? 'All projects · you are in ' + folder + ' (not a project)' : 'Showing every project combined. Pick one for its own numbers.');
      // A real project with no thumbs of its own shows zeros while other projects hold data; say so and link to them.
      var statusEl = document.getElementById('projectStatus');
      var prevHint = document.getElementById('projectEmptyHint'); if (prevHint) prevHint.remove();
      // Count thumbs (not automated rows), and only the projects the All view offers (real projects, not unassigned or local).
      function thumbCount(project) { var c = project && project.counts; return !c ? 0 : (typeof c.thumbs === 'number' ? c.thumbs : (c.feedback || 0)); }
      if (current && current.counts && !thumbCount(current)) {
        var elsewhere = projects.reduce(function (sum, project) { return sum + (project.projectKey === selected || !isRealProject(project) ? 0 : thumbCount(project)); }, 0);
        if (elsewhere > 0) {
          var hint = document.createElement('span'); hint.id = 'projectEmptyHint'; hint.style.display = 'block'; hint.style.marginTop = '6px';
          var allLink = document.createElement('a'); allLink.href = '?project=all' + (pageDir ? '&projectDir=' + encodeURIComponent(pageDir) : ''); allLink.textContent = 'Show all projects'; allLink.style.color = '#5eead4';
          hint.append('No thumbs recorded for this project yet, so its feedback numbers are 0. Your other projects hold ' + elsewhere + ' thumbs. ', allLink, '.');
          statusEl.appendChild(hint);
        }
      }
      // The Active gates card counts global gates plus this project's own, so name both parts: "48 active gates here: 47 global + 1 for this project".
      var globalGates = data.globalGateCount || 0;
      var projectGateTotal = projects.reduce(function (sum, project) { return sum + ((project.counts && project.counts.gates) || 0); }, 0);
      var ownGates = current && current.counts ? (current.counts.gates || 0) : 0;
      document.getElementById('projectGlobalGates').textContent = current
        ? (globalGates + ownGates) + ' active gates here: ' + globalGates + ' global (shared across projects) + ' + ownGates + ' for this project'
        : (globalGates + projectGateTotal) + ' active gates: ' + globalGates + ' global (apply to every project) + ' + projectGateTotal + ' in single projects';
      var cards = document.getElementById('projectCards'); cards.replaceChildren();
      var emptyBox = document.getElementById('projectEmpty'); emptyBox.replaceChildren(); emptyBox.hidden = true;
      if (!selected) {
        var byRecent = function (a, b) { return (Date.parse(b.lastActivity) || 0) - (Date.parse(a.lastActivity) || 0); };
        var active = shown.filter(hasActivity).sort(byRecent);
        var idle = shown.filter(function (project) { return !hasActivity(project); });
        active.forEach(function (project) { cards.appendChild(projectCard(project)); });
        if (!active.length) { var none = document.createElement('p'); none.className = 'pc-when'; none.textContent = 'No project activity recorded yet. Run an agent in a project folder and it will show up here.'; cards.appendChild(none); }
        if (idle.length) {
          var summary = document.createElement('summary'); summary.textContent = idle.length + (idle.length === 1 ? ' project' : ' projects') + ' with no activity';
          var list = document.createElement('ul');
          idle.forEach(function (project) { var item = document.createElement('li'); var link = document.createElement('a'); link.href = '?project=' + encodeURIComponent(project.projectKey); link.textContent = project.projectName; link.style.color = 'inherit'; item.appendChild(link); list.appendChild(item); });
          emptyBox.append(summary, list); emptyBox.hidden = false;
        }
      }
    }).catch(function () { document.getElementById('projectStatus').textContent = 'Project list unavailable'; }).finally(function () { loading = null; });
    return loading;
  }
  function unavailable(data) {
    if (!selected) return;
    var mapping = { team: ['tab-team'], settingsStatus: ['tab-settings'], templateLibrary: ['tab-templates'], analytics: ['tab-enterprise', 'chatPanel'], readiness: ['tab-ai-inventory'], predictive: ['tab-generated'], tokenSavings: ['tokenSavingsPanel'] };
    (data.unavailableMetrics || []).forEach(function (metric) {
      (mapping[metric] || []).forEach(function (id) {
        var container = document.getElementById(id);
        if (!container) return;
        Array.from(container.children).forEach(function (child) { if (!child.classList.contains('project-unavailable-message')) { child.hidden = true; child.style.display = 'none'; } });
        if (!container.querySelector('.project-unavailable-message')) { var message = document.createElement('p'); message.className = 'project-unavailable-message'; message.textContent = 'Unavailable for this project'; container.appendChild(message); }
      });
    });
  }
  document.addEventListener('click', function (event) {
    var anchor = event.target.closest && event.target.closest('a[href]');
    if (!anchor || !selected) return;
    var target = new URL(anchor.href, location.href);
    // A link that names its own project (the "Show all projects" hint) keeps it instead of the selected one.
    if (target.searchParams.get('project') === 'all' || /^\?project=/.test(anchor.getAttribute('href') || '')) return;
    if (target.origin === location.origin && /^\/(dashboard|lessons)(\/|$)/.test(target.pathname)) anchor.href = url(target.href);
  }, true);
  window.ThumbGateProjects = { url: url, refresh: refresh, unavailable: unavailable, selected: selected };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount); else mount();
})();
