(() => {
  const RW_VERSION = "0.3.18";

  // These label dictionaries are a *fast path*, not the only path. They cover
  // the languages seen in real ResearchWeave collection so far. When a label
  // does not match (unknown interface language, or Facebook renamed a
  // control), expandPost() falls back to a structural attempt that is
  // accepted only when it measurably grows the post's visible message
  // content (see structuralExpansionAttempt / structuralOriginalAttempt).
  const MORE_LABELS = new Set([
    "see more", "view more", "show more",
    "ver mais", "mostrar mais",
    "voir plus", "afficher plus",
    "mehr anzeigen", "mehr sehen",
    "mostrar más", "ver más"
  ]);

  const ORIGINAL_LABELS = new Set([
    "view original", "see original", "show original",
    "ver original", "mostrar original",
    "voir l’original", "voir l'original", "afficher l’original", "afficher l'original",
    "original anzeigen", "original ansehen"
  ]);

  const TRANSLATION_UI_LABELS = new Set([
    "rate this translation", "hide original", "show original", "view original", "see original",
    "classifica esta tradução", "ocultar original", "mostrar original", "ver original",
    "évaluer cette traduction", "masquer l’original", "masquer l\'original", "voir l’original", "voir l\'original",
    "bewerte diese übersetzung", "original ausblenden", "original anzeigen",
    "califica esta traducción", "ocultar original", "mostrar original", "ver original"
  ]);

  // Small, closed vocabulary of role badges Facebook shows next to an
  // author's name (admin/moderator/top-contributor style labels). Used only
  // as a last-resort filter in the author header fallback; a structural
  // author link is always preferred when one is available.
  const IGNORED_AUTHOR_LINES = /^(administrador|administrator|admin|moderador|moderator|craque|top contributor|featured|patrocinado|sponsored)/iu;

  // ResearchWeave must only ever READ a post, never act on the researcher's
  // behalf on the platform. Clicks are limited to a few closed vocabularies of
  // labels ("Ver mais", "Ver N respostas"...), and as a second, independent
  // line of defence no click is ever
  // attempted on anything whose visible text or aria-label matches a known
  // social-action control (like/react/comment/share/follow/report/save and
  // their reaction-picker variants), in any of the languages seen so far.
  // This also protects Facebook's own "rate this translation" control
  // explicitly: it is short enough (<=24 chars in several languages) to
  // otherwise be a plausible structural-click candidate, and clicking it
  // would submit translation-quality feedback to Meta on the researcher's
  // behalf — an interaction the tool must never make, regardless of
  // interface language/variant (pt-PT vs pt-BR labels can differ).
  const NEVER_CLICK_LABELS = /^(gosto|curtir|like|reag(e|ir)|react|amei|adorei|haha|uau|wow|triste|sad|grr|angry|cuidado|care|comentar|comment|responder|reply|partilhar|compartilhar|share|seguir|follow|deixar de seguir|unfollow|denunciar|report|guardar|save|enviar|send|j'aime|aimer|réagir|commenter|répondre|partager|suivre|signaler|enregistrer|gefällt mir|kommentieren|antworten|teilen|folgen|melden|speichern|me gusta|comentar|responder|compartir|seguir|denunciar|guardar|classifica esta tradução|avalie esta tradução|avalie a tradução|avaliar esta tradução|rate this translation|évaluer cette traduction|bewerte diese übersetzung|califica esta traducción)$/iu;

  // ResearchWeave must never vote, react or act in a post (see
  // NEVER_CLICK_LABELS above), and that list had nothing about polls. On
  // 2026-11-14 a batch clicked inside a poll: the researcher's own name ended
  // up in its list of voters, and the list of voters (a dialog) was left
  // covering the page. Whatever reads as a vote, or sits inside an option
  // group, is never clicked, whatever else about it matches.
  const VOTE_CONTROL_RE = /\bvot(?:o|os|ar|e|es|ing)\b|\bvota[çc](?:ão|ao|ões|oes)\b|\bvotes?\b|\bpoll\b|\bsondagem\b|\benquete\b|\d\s*%/iu;

  function isPollControl(node) {
    const label = normLabel(node.innerText || node.getAttribute?.("aria-label") || "");
    if (VOTE_CONTROL_RE.test(label)) return true;
    return !!node.closest?.('[role="radiogroup"], [role="radio"], [role="option"], [role="listbox"], [aria-checked]');
  }

  function cleanText(value) {
    return String(value || "")
      .replace(/\u00a0/g, " ")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n[ \t]+/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function normLabel(value) {
    return cleanText(value).toLocaleLowerCase().replace(/\s+/g, " ").trim();
  }

  // Facebook reserves several /groups/<word> routes for its own navigation
  // (the cross-group aggregated feed, discovery, notifications, ...), not
  // for an actual group. Collection is only designed for a specific group's
  // own page, where the DOM shape around a post is what selectMessageBlocks
  // expects — an aggregated feed item is wrapped differently.
  const RESERVED_GROUP_PATH_SEGMENTS = new Set([
    "feed", "discover", "joins", "your", "notifications", "requests", "browse", "create"
  ]);

  function canonicalGroupUrl() {
    const match = location.pathname.match(/^\/groups\/([^/]+)/);
    if (!match) return null;
    if (RESERVED_GROUP_PATH_SEGMENTS.has(match[1].toLowerCase())) return null;
    return `https://www.facebook.com/groups/${match[1]}`;
  }

  function canonicalPostUrl(href) {
    try {
      const url = new URL(href, location.origin);
      const match = url.pathname.match(/\/groups\/([^/]+)\/posts\/(\d+)/);
      if (!match) return null;
      return `https://www.facebook.com/groups/${match[1]}/posts/${match[2]}`;
    } catch (_) {
      return null;
    }
  }

  function postIdFromUrl(url) {
    const match = (url || "").match(/\/posts\/(\d+)/);
    return match ? match[1] : null;
  }

  function visiblePixels(element) {
    const rect = element.getBoundingClientRect();
    const width = Math.max(0, Math.min(rect.right, innerWidth) - Math.max(rect.left, 0));
    const height = Math.max(0, Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0));
    return width * height;
  }

  function isVisible(element) {
    if (!element || !(element instanceof Element)) return false;
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity || 1) === 0) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  // A dir="auto" node nested inside an <a>/button/[role=button] is normally
  // real UI chrome (an author-name link, a "Seguir" button, a timestamp
  // link) and should be excluded from message-text candidates. But real
  // capture data (2026-09-16): a video post's caption, sitting below the
  // video, turned out to be nested inside a whole-card link that opens the
  // video/lightbox — that ancestor wraps far more than just this text, so
  // treating it as "inside a control" dropped the entire caption (post came
  // back with zero candidates despite a long, clearly visible caption). The
  // distinguishing signal: a real control's accessible text IS basically
  // just this node's own text; a card-level wrapper's text is much longer,
  // since it wraps everything the card contains, not only this one block.
  function isInsideRealControl(node, textOf = (element) => cleanText(element.innerText || "")) {
    const ancestor = node.closest("a, button, [role='button'], nav, form");
    if (!ancestor) return false;
    const nodeText = textOf(node);
    if (!nodeText) return true;
    const ancestorText = textOf(ancestor);
    return ancestorText.length <= nodeText.length + 20;
  }

  // Route-derived group identity + route-specific page title. This part does
  // not depend on interface language: it never reads a visible heading, so a
  // generic Facebook chrome heading (e.g. a notifications badge) can never be
  // mistaken for the group/source name.
  function groupName() {
    // Facebook appends a trailing " | <site section>" to the tab title, and
    // that suffix is itself localised (seen: "| Facebook", "| Grupos",
    // "| Groups", ...). Stripping generically by the last "|" avoids having
    // to enumerate every language's word for it.
    const title = (document.title || "").replace(/^\(\d+\)\s*/, "").replace(/\s*\|\s*[^|]+$/, "").trim();
    return title || "Facebook group";
  }

  function permalinkLinks(article) {
    return [...article.querySelectorAll('a[href*="/groups/"][href*="/posts/"]')]
      .map((link) => ({ link, permalink: canonicalPostUrl(link.href) }))
      .filter((entry) => !!entry.permalink);
  }

  function choosePermalink(article) {
    const links = permalinkLinks(article);
    if (!links.length) return null;
    // The post's own timestamp is the link in its header. A link inside a
    // nested [role="article"] belongs to something else: a comment, or an
    // embedded shared post. Choosing by the SHORTEST text used to pick a
    // comment's "2 a" over the post's own "15 de maio de 2024" (2026-11-14),
    // which left the post undated (batches skipped it and never concluded
    // they had passed the start date) and stored the comment's date as the
    // post's. Nearest to the top of the article wins; the text length only
    // breaks ties.
    const own = links.filter((entry) => entry.link.closest?.('[role="article"]') === article);
    const pool = own.length ? own : links;
    const articleTop = article.getBoundingClientRect().top;
    pool.sort((a, b) => {
      const aDistance = Math.abs(a.link.getBoundingClientRect().top - articleTop);
      const bDistance = Math.abs(b.link.getBoundingClientRect().top - articleTop);
      if (Math.abs(aDistance - bDistance) > 4) return aDistance - bDistance;
      const at = cleanText(a.link.innerText || a.link.getAttribute("aria-label") || "");
      const bt = cleanText(b.link.innerText || b.link.getAttribute("aria-label") || "");
      return (at ? Math.min(at.length, 30) : 40) - (bt ? Math.min(bt.length, 30) : 40);
    });
    return pool[0];
  }

  // Every click the extension makes goes through here, so that a page that
  // is left during a collection can say which click it was (see the
  // pagehide note next to the navigation guard).
  let lastAutoClick = null;
  function autoClick(node, where) {
    lastAutoClick = {
      where,
      tag: node.tagName,
      role: node.getAttribute?.("role") || null,
      href: node.closest?.("a[href]")?.getAttribute("href")?.slice(0, 160) || null,
      label: String(node.innerText || node.getAttribute?.("aria-label") || "").trim().slice(0, 80),
      at: Date.now()
    };
    node.click();
    return true;
  }

  function clickMatchingControls(article, labels) {
    // Deliberately not geometrically bounded — see the comment in
    // expandPost() on why bounding this specific, closed-vocabulary click
    // (only ever "Ver mais"/"Ver original"-style labels, never a social
    // action) caused real data loss instead of adding real safety.
    let clicked = 0;
    const nodes = [...article.querySelectorAll('div[role="button"], span[role="button"], button, a')];
    for (const node of nodes) {
      if (!isVisible(node)) continue;
      const label = normLabel(node.innerText || node.getAttribute("aria-label") || node.getAttribute("title") || "");
      if (!label || !labels.has(label)) continue;
      if (isPollControl(node)) continue;
      try {
        if (autoClick(node, "expand_label")) clicked += 1;
      } catch (_) {}
    }
    return clicked;
  }

  // Bounds of the post's own message content, computed once before any
  // clicking happens, and reused to keep every click (known-label or
  // structural) strictly inside the post — never the like/comment/share
  // action bar below it, and never inside a comment/reply.
  function contentClickBounds(article, permalinkEntry) {
    const articleRect = article.getBoundingClientRect();
    let headerBottom = permalinkEntry?.link?.getBoundingClientRect().bottom ?? articleRect.top;
    const mediaTop = firstLargeMediaTop(article);
    const fallbackEnd = articleRect.top + Math.min(Math.max(articleRect.height * 0.55, 260), 720);
    let contentEnd = mediaTop ?? fallbackEnd;
    // Sanity check: headerBottom must sit above contentEnd by a meaningful
    // margin, or this "article" is not the one the researcher is actually
    // looking at (seen with Facebook's photo/lightbox view, where a
    // background feed article can still be matched by [role="article"]).
    // Rather than silently finding zero candidates, widen to the whole
    // article — NEVER_CLICK_LABELS still guards every click regardless.
    let widened = false;
    if (contentEnd - headerBottom < 40) {
      headerBottom = articleRect.top;
      contentEnd = articleRect.bottom;
      widened = true;
    }
    // Hard safety cap, independent of the estimate/widen logic above: never
    // let post-content bounds extend past the engagement-summary row
    // (like/comment/share counts). Real capture data (2026-09-15): the user
    // caught a post's like count going up by one after a collection run —
    // this post has very little caption text before a large attached
    // image, exactly the shape that trips the `widened` fallback above,
    // which the comment on it candidly says relies on NEVER_CLICK_LABELS
    // for safety once triggered. That is not actually sufficient: the
    // engagement row's counts render as bare numbers ("119") with no
    // "gosto"/"like" text for NEVER_CLICK_LABELS to match, so a widened
    // content area (which a since-removed guessing click depended on) could
    // reach one. Anchor
    // on the same data-ad-rendering-role="comment_button" marker already
    // used elsewhere in this file (Increment 2) to find exactly where that
    // row starts, and never let contentEnd reach it, however headerBottom/
    // contentEnd were computed above.
    const commentIcon = article.querySelector(COMMENT_COUNT_ICON_SELECTOR);
    if (commentIcon) {
      const engagementRowTop = commentIcon.getBoundingClientRect().top;
      if (engagementRowTop > headerBottom) contentEnd = Math.min(contentEnd, engagementRowTop - 4);
    }
    return { headerBottom, contentEnd, widened };
  }

  function postMessageLength(article) {
    // A cheap, monotonic proxy for "how much message text is currently
    // visible", used to validate structural clicks by their effect rather
    // than by trusting a guessed selector.
    let total = 0;
    for (const node of article.querySelectorAll('div[dir="auto"], span[dir="auto"]')) {
      if (!isVisible(node)) continue;
      total += cleanText(node.innerText).length;
    }
    return total;
  }

  // Facebook does not always re-render synchronously after a click: on some
  // posts the "Ver mais" expansion only shows up 500ms-1s later. Polling
  // instead of trusting one fixed delay is what actually fixes truncated
  // captures (a real post was missed this way: the click worked, but the
  // text was read before Facebook had updated it).
  async function waitForGrowth(article, before, timeoutMs = 1500, intervalMs = 150) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
      if (postMessageLength(article) > before + 8) return true;
    }
    return false;
  }

  // Only controls whose label is in the closed MORE_LABELS / ORIGINAL_LABELS
  // vocabularies are ever clicked. There used to be a fallback that clicked
  // any short, unlabelled button in the post's content area, looking for an
  // unknown "more" control; it voted in a poll on 2026-11-14 (and, earlier,
  // raised a Like count), so it is gone, and a "more" control that is not in
  // the vocabulary is simply not expanded.
  async function expandPost(article, permalinkEntry) {
    // Known-label clicks ("Ver mais" / "Ver original") are NOT geometrically
    // bounded: the label match itself
    // is the safety guarantee here (MORE_LABELS/ORIGINAL_LABELS can never
    // match a social-action control), and bounding them turned out to be a
    // real regression — a real batch-collection run showed a post that had
    // previously expanded correctly losing its "Ver mais" click entirely
    // (0 known_more_clicks) once bounding was added, because the post's
    // on-screen geometry at click time put the control just outside the
    // estimated content region. Facebook can also reveal a *second* "Ver
    // mais" after the first click (long posts with an internal list), so
    // this clicks known labels in a short loop, not just once.
    let knownMoreClicks = 0;
    let knownGrew = false;
    for (let round = 0; round < 3; round += 1) {
      const before = postMessageLength(article);
      const clicks = clickMatchingControls(article, MORE_LABELS);
      if (!clicks) break;
      knownMoreClicks += clicks;
      const grew = await waitForGrowth(article, before);
      if (grew) knownGrew = true;
      if (!grew) break;
    }
    const beforeOriginalClick = postMessageLength(article);
    const knownOriginalClicks = clickMatchingControls(article, ORIGINAL_LABELS);
    if (knownOriginalClicks) {
      const grew = await waitForGrowth(article, beforeOriginalClick);
      if (grew) knownGrew = true;
    }

    return {
      known_more_clicks: knownMoreClicks,
      known_original_clicks: knownOriginalClicks,
      known_click_grew_content: knownGrew,
      // Kept so the captured data keeps its shape; nothing is guessed any more.
      structural_more_attempted: 0,
      structural_more_clicked: false,
      structural_original_attempted: 0,
      structural_original_clicked: false
    };
  }

  function borderIndentScore(node, article) {
    let score = 0;
    let current = node;
    for (let i = 0; current && current !== article && i < 5; i += 1) {
      const style = getComputedStyle(current);
      const border = parseFloat(style.borderLeftWidth || "0") || 0;
      const margin = parseFloat(style.marginLeft || "0") || 0;
      const padding = parseFloat(style.paddingLeft || "0") || 0;
      if (border >= 2) score += 10 + border;
      if (margin >= 12) score += Math.min(8, margin / 6);
      if (padding >= 12) score += Math.min(6, padding / 8);
      current = current.parentElement;
    }
    return score;
  }

  function firstLargeMediaTop(article) {
    let top = Infinity;
    for (const img of article.querySelectorAll("img")) {
      if (!isVisible(img)) continue;
      const rect = img.getBoundingClientRect();
      const width = img.naturalWidth || rect.width || 0;
      const height = img.naturalHeight || rect.height || 0;
      if (width >= 180 && height >= 120) top = Math.min(top, rect.top);
    }
    for (const video of article.querySelectorAll("video")) {
      if (!isVisible(video)) continue;
      top = Math.min(top, video.getBoundingClientRect().top);
    }
    return Number.isFinite(top) ? top : null;
  }

  // Real content images/video (a post's own attached photo, a comment's
  // sticker/GIF/photo reply), not avatars or UI icons — same size
  // threshold as firstLargeMediaTop() above, which was already tuned
  // against real capture data to tell them apart. Requested by the user
  // (2026-09-16), prompted directly by a comment that turned out to be
  // image-only (a photo of a yellow jerry can) with nothing else to
  // capture — read-only, never clicks anything, so carries none of the
  // click-safety concerns elsewhere in this file. The actual download (if
  // the researcher has turned media capture on for this study) happens
  // server-side once the URL reaches the backend, not here.
  function extractMediaInBounds(root, top, bottom) {
    const media = [];
    const seen = new Set();
    for (const img of root.querySelectorAll("img")) {
      if (!isVisible(img)) continue;
      const rect = img.getBoundingClientRect();
      if (rect.bottom < top - 4 || rect.top > bottom + 4) continue;
      // Real capture data (2026-09-16): a like-reaction icon and a laughing
      // emoji sprite both slipped through as "real content" images inside a
      // comment, alongside the genuine attached photo. Both are decorative
      // reaction icons rendered small (~16-20px) but backed by a
      // high-resolution asset (naturalWidth/Height around 300x300) — the
      // opposite shape from firstLargeMediaTop()'s original use (a post's
      // own attached photo, always genuinely large on screen too), so
      // prioritising naturalWidth the way that function does let them
      // through here. Prioritise the RENDERED size instead — what's
      // actually shown as a big image, not what the underlying asset file
      // happens to be — falling back to natural size only if the element
      // isn't actually laid out yet (rect size 0).
      const src = img.currentSrc || img.src || "";
      // Confirmed straight from the offending rows (2026-09-16): every one
      // of those reaction icons was an inline `data:image/svg+xml,...` URI
      // — Facebook's own decorative reaction sprites, never a real
      // user-uploaded photo/video, regardless of what size they happen to
      // render at. A second, independent guard on top of the rendered-size
      // one above; real content is always fetched from an actual URL.
      if (src.startsWith("data:")) continue;
      const width = rect.width || img.naturalWidth || 0;
      const height = rect.height || img.naturalHeight || 0;
      // Portrait attachments can be narrow; avatars and reaction icons
      // remain small in BOTH dimensions. Never use natural asset size.
      if (Math.min(width, height) < 60 || Math.max(width, height) < 120 || width * height < 9000) continue;
      if (!src || seen.has(src)) continue;
      seen.add(src);
      media.push({ media_type: "image", source_url: src, width: Math.round(width), height: Math.round(height) });
    }
    // Facebook videos are frequently served as blob:/MediaSource streams
    // with no plain fetchable .src at all — best-effort only, unlike
    // images above; a video that can't be resolved to a real URL here
    // simply isn't reported, rather than sending an unusable blob: link.
    for (const video of root.querySelectorAll("video")) {
      if (!isVisible(video)) continue;
      const rect = video.getBoundingClientRect();
      if (rect.bottom < top - 4 || rect.top > bottom + 4) continue;
      const rawSrc = video.currentSrc || video.src || video.querySelector("source")?.src || "";
      if (!rawSrc || rawSrc.startsWith("blob:") || seen.has(rawSrc)) continue;
      seen.add(rawSrc);
      media.push({
        media_type: "video",
        source_url: rawSrc,
        width: Math.round(rect.width) || null,
        height: Math.round(rect.height) || null
      });
    }
    return media;
  }

  function candidateMessageNodes(article, headerBottom, contentEnd, textOf = (node) => cleanText(node.innerText)) {
    const inBounds = (node) => {
      const rect = node.getBoundingClientRect();
      if (headerBottom != null && rect.bottom < headerBottom - 4) return false;
      if (contentEnd != null && rect.top > contentEnd + 4) return false;
      return true;
    };

    const knownSelectors = [
      '[data-ad-preview="message"]',
      '[data-ad-comet-preview="message"]',
      '[data-ad-rendering-role="story_message"]'
    ];
    const known = [];
    for (const selector of knownSelectors) {
      for (const node of article.querySelectorAll(selector)) {
        if (!isVisible(node)) continue;
        // Bounded the same way as the generic path below — without this, a
        // shared search root that also contains the post's own
        // story_message marker anywhere (real capture data, 2026-09-15: a
        // Facebook comments dialog embeds the post's own message container
        // somewhere in its DOM) hijacks EVERY band search done against that
        // root onto that one post-message container, ignoring whatever band
        // was actually requested. Real bug this caused: 13/13 comment bands
        // came back with zero candidates despite real, well-bounded,
        // non-excluded comment text being visibly present in every one of
        // them (confirmed via a generic, unbounded-selector debug dump).
        if (!inBounds(node)) continue;
        const text = textOf(node);
        if (!text) continue;
        known.push(node);
      }
    }
    if (known.length) {
      const expanded = [...known];
      for (const container of known) {
        for (const child of container.querySelectorAll('div[dir="auto"], span[dir="auto"]')) {
          if (!isVisible(child)) continue;
          if (!inBounds(child)) continue;
          const text = cleanText(child.innerText);
          if (text) expanded.push(child);
        }
      }
      return dedupeNodes(expanded, textOf);
    }

    const candidates = [];
    const selectors = 'div[dir="auto"], span[dir="auto"]';
    for (const node of article.querySelectorAll(selectors)) {
      if (!isVisible(node)) continue;
      if (isInsideRealControl(node, textOf)) continue;
      const text = textOf(node);
      // Real capture data (2026-09-15): a real comment whose entire text
      // was "No" (2 chars) was silently dropped by the old `< 3` floor —
      // then, after lowering it to `< 2`, a real comment that was just "?"
      // (1 char) hit the exact same problem. Lowered again to exclude only
      // a truly empty string. A lone piece of UI noise (a stray "·"
      // separator, say) slipping through here is still caught server-side
      // by is_control_label_only() in facebook_parsing.py before it could
      // ever be selected as a comment's text — that filter already existed
      // for exactly this kind of chrome, independent of length.
      if (text.length < 1 || text.length > 12000) continue;
      if (!inBounds(node)) continue;
      candidates.push(node);
    }
    return dedupeNodes(candidates, textOf);
  }

  function dedupeNodes(nodes, textOf = (node) => cleanText(node.innerText)) {
    const unique = [];
    for (const node of nodes) {
      const text = textOf(node);
      if (!text) continue;
      // Prefer a coherent ancestor over many identical descendant spans.
      const duplicateIndex = unique.findIndex((existing) => textOf(existing) === text);
      if (duplicateIndex >= 0) {
        if (node.contains(unique[duplicateIndex])) unique[duplicateIndex] = node;
        continue;
      }
      unique.push(node);
    }
    return unique;
  }

  function translationMarkers(article) {
    const markers = [];
    const nodes = [...article.querySelectorAll('div[role="button"], span[role="button"], button, a')];
    for (const node of nodes) {
      if (!isVisible(node)) continue;
      const label = normLabel(node.innerText || node.getAttribute("aria-label") || node.getAttribute("title") || "");
      if (!label || !TRANSLATION_UI_LABELS.has(label)) continue;
      const rect = node.getBoundingClientRect();
      markers.push({ node, label, top: rect.top, bottom: rect.bottom });
    }
    return markers;
  }

  function rowTranslationEvidence(row, markers) {
    let score = 0;
    for (const marker of markers) {
      // Translation controls are normally directly below the translated block.
      const gap = marker.top - row.bottom;
      if (gap >= -8 && gap <= 150) score = Math.max(score, 100 - Math.max(0, gap));
      // A marker may also sit inside a wrapper containing the translated text.
      if (row.node.contains(marker.node) || marker.node.parentElement?.contains(row.node)) score = Math.max(score, 120);
    }
    if (score > 0 && row.indentScore >= 9) score += 12;
    return score;
  }

  // The post's own action row ("Gosto"/"Comentar"/"Partilhar") is a much
  // tighter, more reliable "post content ends here" boundary than the
  // media-top/height-percentage estimate in contentClickBounds() — which,
  // for a short post with a long comment section rendered in the same
  // [role="article"] (real feed view, not a permalink page), can extend
  // well past the post's own text and let comment content leak into the
  // post's own candidate list. "Comentar"/"Comment" (post-level) is
  // distinct from "Responder"/"Reply" (comment-level, see REPLY_LABELS
  // below) so this never collides with comment markers.
  const POST_ACTION_LABELS = new Set(["comentar", "comment", "commenter", "kommentieren"]);

  function findPostActionBarTop(article, lowerBoundHint) {
    let top = null;
    for (const node of article.querySelectorAll('div[role="button"], span[role="button"], a, div, span')) {
      if (!isVisible(node)) continue;
      if (node.children.length > 2) continue;
      const rect = node.getBoundingClientRect();
      if (lowerBoundHint != null && rect.top < lowerBoundHint - 2) continue;
      const label = normLabel(node.innerText || node.getAttribute("aria-label") || "");
      if (!label || !POST_ACTION_LABELS.has(label)) continue;
      if (top == null || rect.top < top) top = rect.top;
    }
    return top;
  }

  // Structural, locale-independent alternative to findPostActionBarTop()
  // above: the same data-ad-rendering-role="comment_button" marker already
  // relied on elsewhere in this file (opening the comments dialog, finding
  // where a post's own content ends before its comments in Increment 2).
  // Tried first because it does not depend on matching an exact button
  // label. Real capture data (2026-09-16): on a tall video post, the
  // label-matched action row (POST_ACTION_LABELS) was not found at all —
  // most likely not yet mounted in Facebook's virtualised feed this far
  // down the article — silently falling back to the media-top estimate and
  // reproducing the exact caption-gets-clipped bug this was meant to fix.
  function postContentLowerBound(article, headerBottom) {
    const commentIcon = article.querySelector(COMMENT_COUNT_ICON_SELECTOR);
    if (commentIcon) {
      const top = commentIcon.getBoundingClientRect().top;
      if (headerBottom == null || top > headerBottom) return top - 4;
    }
    return findPostActionBarTop(article, headerBottom);
  }

  // Gathers every candidate message block with its measured geometry. Does
  // NOT decide which one is the original or the translation — that decision
  // is made server-side (Python), against the full candidate set, so it can
  // be fixed and regression-tested without re-visiting Facebook.
  function sharedContentEvidence(article, permalinkEntry, headerBottom, contentEnd) {
    const inPost = (node) => {
      const rect = node.getBoundingClientRect();
      return isVisible(node) && rect.top >= headerBottom - 4 &&
        (contentEnd == null || rect.bottom <= contentEnd + 4);
    };
    const links = [...article.querySelectorAll('a[href]')].filter(inPost);
    const shareLinks = links.filter((link) => {
      try {
        const url = new URL(link.href);
        const displayed = cleanText(link.innerText);
        const visibleUrl = /^https:\/\//i.test(displayed) ? new URL(displayed) : null;
        const facebook = (value) => ['facebook.com', 'www.facebook.com', 'm.facebook.com', 'web.facebook.com'].includes(value.hostname);
        return url.protocol === 'https:' && facebook(url) && (
          /^\/share\//.test(url.pathname) ||
          (visibleUrl && facebook(visibleUrl) && /^\/share\//.test(visibleUrl.pathname) &&
            /^\/(?:[^/]+\/posts|groups\/[^/]+\/posts)\//.test(url.pathname))
        );
      } catch (_) { return false; }
    });
    if (!shareLinks.length) return { captures: [], roots: [] };

    // Find a separate embedded card, never an ancestor of the outer post
    // header or the sharing author's link-only message. If the structure
    // is ambiguous, retain the share URL and report no captured description.
    const roots = [];
    for (const media of article.querySelectorAll('video, img')) {
      if (!inPost(media)) continue;
      for (let node = media.parentElement; node && node !== article; node = node.parentElement) {
        if (node.contains(permalinkEntry.link) || shareLinks.some((link) => node.contains(link))) break;
        if (!inPost(node)) continue;
        const hasSourceHeader = [...node.querySelectorAll('a[href]')].some((link) =>
          cleanText(link.innerText) && link.getBoundingClientRect().top < media.getBoundingClientRect().top);
        const hasFollow = /(?:^|\n|·)\s*(?:Follow|Seguir|Suivre|Folgen)\s*(?:\n|$)/i.test(node.innerText || '');
        if (hasSourceHeader && (hasFollow || node.getAttribute('role') === 'article')) {
          roots.push(node);
          break;
        }
      }
    }
    const uniqueRoots = [...new Set(roots)].filter((root, i, all) =>
      !all.some((other, j) => j !== i && other.contains(root)));
    const captures = [...new Map(shareLinks.map((link) => [link.href, {
      source_url: link.href, link_text: cleanText(link.innerText),
      evidence: 'share_link', text_displayed: ''
    }])).values()];
    // Only attach a card to a URL when the association is unambiguous.
    if (captures.length === 1 && uniqueRoots.length === 1) {
      const root = uniqueRoots[0];
      const texts = candidateMessageNodes(root, null, null)
        .filter((node) => !isInsideRealControl(node))
        .map((node) => cleanText(node.innerText)).filter(Boolean);
      captures[0].text_displayed = [...new Set(texts)]
        .filter((text, i, all) => !all.some((other, j) => j !== i && other.includes(text)))
        .join('\n\n');
      captures[0].evidence = 'embedded_card';
      if (!captures[0].text_displayed) {
        captures[0].description_diagnostics = [...root.querySelectorAll('div[dir="auto"], span[dir="auto"]')]
          .slice(0, 30).map((node) => ({
            text: cleanText(node.innerText).slice(0, 500),
            visible: isVisible(node), excluded_as_control: isInsideRealControl(node)
          }));
      }
    }
    return { captures, roots: uniqueRoots };
  }

  function selectMessageBlocks(article, permalinkEntry) {
    const { headerBottom, contentEnd: estimatedContentEnd } = contentClickBounds(article, permalinkEntry);
    const actionBarTop = postContentLowerBound(article, headerBottom);
    // Prefer the post's own action row (Like/Comment/Share) as the lower
    // bound whenever it can be found: it is the true structural end of the
    // post, whichever way round media and caption happen to be laid out.
    // Real capture data (2026-09-16): a video-first, caption-below post
    // (video immediately after the header, caption rendered underneath it)
    // has a media-top estimate that sits well ABOVE the real caption, so
    // taking Math.min() of the two (the previous logic here) always picked
    // the media-top estimate and silently excluded the entire caption as
    // "out of bounds" — zero candidates found even though the post had a
    // long, clearly visible caption. The media-top estimate is now only a
    // fallback for when the action row genuinely cannot be located.
    const contentEnd = actionBarTop != null ? actionBarTop : estimatedContentEnd;

    const shared = sharedContentEvidence(article, permalinkEntry, headerBottom, actionBarTop);
    const nodes = candidateMessageNodes(article, headerBottom, contentEnd).filter((node) =>
      !shared.roots.some((root) => root.contains(node) || node.contains(root)));
    const markers = translationMarkers(article);
    const rows = nodes.map((node) => {
      const rect = node.getBoundingClientRect();
      const row = {
        node,
        text: cleanText(node.innerText),
        top: rect.top,
        bottom: rect.bottom,
        indentScore: borderIndentScore(node, article)
      };
      row.translationEvidence = rowTranslationEvidence(row, markers);
      return row;
    }).filter((row) => row.text);

    rows.sort((a, b) => a.top - b.top || b.text.length - a.text.length);

    // Drop very small fragments that are wholly contained in a larger nearby text block.
    const filtered = [];
    for (const row of rows) {
      const covered = filtered.some((f) => f.text.includes(row.text) && Math.abs(f.top - row.top) < 80);
      if (!covered) filtered.push(row);
    }

    return { rows: filtered.slice(0, 12), markers, sharedContent: shared.captures, sharedRoots: shared.roots };
  }

  // Read-only diagnostics used only when zero message candidates were found,
  // so a Facebook DOM change can be diagnosed from the browser console (F12
  // on the Facebook tab) instead of guessing blind. Never changes behaviour.
  function diagnoseNoCandidates(article, headerBottom, contentEnd) {
    const allDirAuto = [...article.querySelectorAll('div[dir="auto"], span[dir="auto"]')];
    let visible = 0;
    let excludedInteractive = 0;
    let excludedLength = 0;
    let excludedBounds = 0;
    let passed = 0;
    const outOfBoundsSamples = [];
    for (const node of allDirAuto) {
      if (!isVisible(node)) continue;
      visible += 1;
      if (isInsideRealControl(node)) {
        excludedInteractive += 1;
        continue;
      }
      const text = cleanText(node.innerText);
      if (text.length < 1 || text.length > 12000) {
        excludedLength += 1;
        continue;
      }
      const rect = node.getBoundingClientRect();
      const outsideBounds = (headerBottom != null && rect.bottom < headerBottom - 4)
        || (contentEnd != null && rect.top > contentEnd + 4);
      if (outsideBounds) {
        excludedBounds += 1;
        if (outOfBoundsSamples.length < 6) {
          outOfBoundsSamples.push({ text: text.slice(0, 80), top: Math.round(rect.top), bottom: Math.round(rect.bottom) });
        }
        continue;
      }
      passed += 1;
    }
    const knownSelectorCounts = {};
    for (const selector of [
      '[data-ad-preview="message"]',
      '[data-ad-comet-preview="message"]',
      '[data-ad-rendering-role="story_message"]'
    ]) {
      knownSelectorCounts[selector] = article.querySelectorAll(selector).length;
    }
    return {
      total_dir_auto_nodes: allDirAuto.length,
      visible_dir_auto_nodes: visible,
      excluded_inside_interactive: excludedInteractive,
      excluded_by_length: excludedLength,
      excluded_outside_bounds: excludedBounds,
      passed_all_filters: passed,
      header_bottom: headerBottom != null ? Math.round(headerBottom) : null,
      content_end: contentEnd != null ? Math.round(contentEnd) : null,
      known_selector_counts: knownSelectorCounts,
      out_of_bounds_samples: outOfBoundsSamples
    };
  }

  // Gathers every plausible author link/line with its raw signals. Does NOT
  // pick a winner — Python scores and picks, using the same formula that
  // worked in v0.3.4, so it can be tuned/tested without a browser.
  function gatherAuthorCandidates(article, permalinkEntry, messageRows, publicationRaw, sharedRoots = []) {
    const messageTop = messageRows.length ? Math.min(...messageRows.map((row) => row.top)) : Infinity;
    const articleTop = article.getBoundingClientRect().top;
    const permalinkTop = permalinkEntry?.link?.getBoundingClientRect().top ?? messageTop;
    const candidates = [];

    for (const link of article.querySelectorAll("a[href]")) {
      if (!isVisible(link)) continue;
      if (sharedRoots.some((root) => root.contains(link))) continue;
      if (canonicalPostUrl(link.href)) continue;
      const rect = link.getBoundingClientRect();
      if (rect.top < articleTop - 4 || rect.top > messageTop + 8) continue;
      const text = cleanText(link.innerText || link.getAttribute("aria-label") || "");
      if (!text || text.length > 160) continue;
      const href = link.href || "";
      candidates.push({
        display: text,
        href,
        top: rect.top,
        is_profile_php: /facebook\.com\/profile\.php\?/i.test(href),
        is_group_user_link: /facebook\.com\/groups\/[^/]+\/user\/\d+/i.test(href),
        is_generic_profile_link: /facebook\.com\/[A-Za-z0-9._-]+\/?(?:\?|$)/i.test(href)
          && !/\/(?:help|privacy|policies|share|watch|marketplace|groups)(?:\/|$)/i.test(href),
        before_permalink: rect.top <= permalinkTop + 8,
        looks_like_timestamp: /^\d+\s*(?:[smhdwy]|min|h|d|j|sem|w)$/iu.test(text)
      });
    }

    // Conservative fallback lines for when no structural author link is
    // exposed by the current Facebook DOM: the article header text before
    // the timestamp line.
    const lines = cleanText(article.innerText).split("\n").map((v) => v.trim()).filter(Boolean);
    const stopAt = publicationRaw ? lines.findIndex((line) => line === publicationRaw) : -1;
    const headerLines = (stopAt > 0 ? lines.slice(0, stopAt) : lines.slice(0, 4));

    return { candidates, headerLines };
  }

  // Facebook chrome/internal domains — never "a link the post attached",
  // just navigation (mentions, hashtag search, share, the group itself).
  const INTERNAL_LINK_HOSTS = /(^|\.)(facebook\.com|fb\.com|fb\.watch|fb\.me|messenger\.com|instagram\.com)$/i;

  // Read-only: which external (non-Facebook) links does this post attach or
  // mention (e.g. a shared news article's link-preview card)? Not bounded
  // below by contentEnd — that estimate is tuned for text blocks and a link
  // card's own thumbnail would throw it off — but starts no earlier than
  // headerBottom and keeps only the first few found in document order,
  // since comments (which can contain their own unrelated links) always
  // come later in the DOM than the post's own content.
  function extractExternalLinks(article, headerBottom) {
    const seen = new Set();
    const links = [];
    for (const link of article.querySelectorAll("a[href]")) {
      if (links.length >= 3) break;
      if (!isVisible(link)) continue;
      const rect = link.getBoundingClientRect();
      if (headerBottom != null && rect.top < headerBottom - 4) continue;
      let url;
      try {
        url = new URL(link.href, location.origin);
      } catch (_) {
        continue;
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") continue;
      if (INTERNAL_LINK_HOSTS.test(url.hostname)) continue;
      const normalised = `${url.origin}${url.pathname}${url.search}`;
      if (seen.has(normalised)) continue;
      seen.add(normalised);
      const text = cleanText(link.innerText || link.getAttribute("aria-label") || "");
      links.push({ url: link.href, host: url.hostname, text: text.slice(0, 160) || null });
    }
    return links;
  }

  function rawCapture(article, rowsInfo, expansion, permalinkEntry, authorInfo) {
    const { headerBottom } = contentClickBounds(article, permalinkEntry);
    return {
      article_text: cleanText(article.innerText).slice(0, 20000),
      shared_content: rowsInfo.sharedContent || [],
      candidates: rowsInfo.rows.map((row) => ({
        text: row.text.slice(0, 3500),
        indent_score: Math.round(row.indentScore * 10) / 10,
        top: Math.round(row.top),
        bottom: Math.round(row.bottom),
        translation_evidence: row.translationEvidence
      })),
      translation_markers: rowsInfo.markers.map((m) => m.label),
      author_candidates: authorInfo.candidates,
      header_lines: authorInfo.headerLines,
      external_links: extractExternalLinks(article, headerBottom),
      expansion,
      permalink_text: cleanText(permalinkEntry?.link?.innerText || "") || null,
      permalink_aria_label: permalinkEntry?.link?.getAttribute("aria-label") || null,
      permalink_title: permalinkEntry?.link?.getAttribute("title") || null,
      engagement: postEngagementCounts(article)
    };
  }

  function findCandidates() {
    const articles = [...document.querySelectorAll('[role="article"]')];
    const candidates = [];
    for (const article of articles) {
      const permalinkEntry = choosePermalink(article);
      if (!permalinkEntry?.permalink) continue;
      const pixels = visiblePixels(article);
      if (pixels <= 0) continue;
      candidates.push({ article, permalinkEntry, pixels, top: article.getBoundingClientRect().top });
    }
    candidates.sort((a, b) => (b.pixels - a.pixels) || (Math.abs(a.top) - Math.abs(b.top)));
    return candidates;
  }

  function extractPublication(article, permalinkEntry) {
    const link = permalinkEntry?.link || null;
    const raw = cleanText(
      link?.innerText ||
      link?.getAttribute("aria-label") ||
      link?.getAttribute("title") ||
      ""
    ) || null;

    let iso = null;
    const time = article.querySelector("time[datetime]");
    if (time?.getAttribute("datetime")) {
      const value = time.getAttribute("datetime");
      const date = new Date(value);
      if (!Number.isNaN(date.getTime())) iso = date.toISOString();
    }
    if (!iso) {
      const unixNode = article.querySelector("[data-utime]");
      const unixValue = unixNode?.getAttribute("data-utime");
      if (unixValue && /^\d{9,13}$/.test(unixValue)) {
        const seconds = unixValue.length >= 13 ? Number(unixValue) / 1000 : Number(unixValue);
        const date = new Date(seconds * 1000);
        if (!Number.isNaN(date.getTime())) iso = date.toISOString();
      }
    }
    // The timestamp link's own aria-label carries the full date and time
    // ("Sábado, 18 de maio de 2024 às 19:57"), cheap to read.
    if (!iso) {
      const exact = parseExactTimestamp(link?.getAttribute("aria-label"));
      if (exact) iso = exact.toISOString();
    }
    return { raw, iso };
  }

  // The same, plus a look at the header lines of the post, for the paths that
  // build the post's payload (the batch only needs the cheap one to place a
  // post in its date range). Facebook shows the full date and time as one of
  // the first lines of the post ("Sábado, 18 de maio de 2024 às 19:57"). Only
  // an explicit year AND time is turned into a timestamp: a bare date would
  // invent a time of day. The time is Facebook's, in the browser's zone.
  function extractPublicationExact(article, permalinkEntry) {
    const publication = extractPublication(article, permalinkEntry);
    if (publication.iso) return publication;
    const lines = cleanText(article.innerText || "").split("\n").slice(0, 8);
    for (const line of lines) {
      const exact = parseExactTimestamp(line);
      if (exact) return { ...publication, iso: exact.toISOString() };
    }
    return publication;
  }

  // ---------------------------------------------------------------------
  // Comments & replies (Increment 2).
  //
  // Facebook exposes no stable container class for "one comment" — the same
  // problem posts had. The one label that appears exactly once per comment
  // AND once per reply, and never on the post itself (the post's own action
  // bar says "Comentar"/"Comment", not "Responder"/"Reply"), is the reply
  // action. That makes it a reliable structural anchor: every "Responder"
  // marks the end of exactly one comment/reply's content, so the space
  // between two consecutive markers (in document order) is one comment.
  //
  // This is the least proven part of the whole extension — unlike the post
  // path, it has had no live testing at all yet. Wrapped in try/catch at
  // the call site so a failure here can never break post collection itself.
  // ---------------------------------------------------------------------

  // Real capture data (2026-09-15) forced a correction to the original
  // design assumption here: comments are NOT reliably descendants of the
  // post's own [role="article"] in a group feed — a real collection showed
  // the chosen article ending well above comments that were clearly
  // rendered on screen (zero dir="auto" nodes found below the article's own
  // bottom edge). Comments for a post typically live in a sibling
  // container instead. Walk up from the article until a container is found
  // that actually extends further down than the article itself, and use
  // THAT as the search root for comment markers/expansion — bounded below
  // by the next post's own article (if any), so a broadened root can never
  // bleed into a different post's comments.
  function findCommentSearchRoot(article) {
    let root = article;
    let node = article.parentElement;
    let guard = 0;
    const articleBottom = article.getBoundingClientRect().bottom;
    while (node && guard < 8) {
      const rect = node.getBoundingClientRect();
      if (rect.bottom > articleBottom + 40) {
        root = node;
        break;
      }
      node = node.parentElement;
      guard += 1;
    }
    return root;
  }

  // Real capture data (2026-09-15): the first `[role="article"]` found
  // below the post landed only ~12px past the post's own boundary —
  // individual comments are very likely also marked role="article" for
  // accessibility, so a naive "next article" search finds the first
  // comment and mistakes it for a different post, capping the comment
  // search window to almost nothing. A genuinely different post normally
  // has a full header/text/media/action-bar of its own between it and the
  // current post's last comment, so require a meaningful gap before
  // treating a found article as the boundary rather than trusting any
  // match at all.
  const NEXT_POST_MIN_GAP = 300;

  function findNextArticleTop(root, article) {
    const articleBottom = article.getBoundingClientRect().bottom;
    let minTop = Infinity;
    for (const other of root.querySelectorAll('[role="article"]')) {
      if (other === article || article.contains(other)) continue;
      const rect = other.getBoundingClientRect();
      if (rect.top > articleBottom + NEXT_POST_MIN_GAP) minTop = Math.min(minTop, rect.top);
    }
    return Number.isFinite(minTop) ? minTop : null;
  }

  const REPLY_LABELS = new Set(["responder", "reply", "répondre", "antworten"]);
  const LOAD_MORE_COMMENTS_LABELS = new Set([
    "ver mais comentários", "view more comments", "see more comments",
    "voir plus de commentaires", "mehr kommentare anzeigen", "ver más comentarios",
    // Same "load more" action, but paginating an already-open reply thread
    // rather than the top-level comment list — no count in the label, so it
    // cannot be part of EXPAND_REPLIES_RE below. Real capture (2026-09-15)
    // showed this exact label present and never clicked.
    "ver mais respostas", "view more replies", "see more replies",
    "voir plus de réponses", "mehr antworten anzeigen", "ver más respuestas"
  ]);
  // Reply counts are dynamic ("Ver 7 respostas", "View 1 reply"), so this is
  // a pattern, not a closed label set like the others.
  const EXPAND_REPLIES_RE = /^(?:ver|view|see|voir)\s+\d+\s+(?:resposta|respostas|reply|replies|r[eé]ponses?|respuestas?)$/iu;
  const IGNORED_COMMENT_LINK_TEXT_RE = /^(seguir|deixar de seguir|follow|unfollow|responder|reply|répondre|antworten|partilhar|compartilhar|share|ver tradução|see translation|classifica esta tradução|rate this translation|editado|edited)$/iu;

  function stableCommentId(postExternalId, authorRef, text) {
    const basis = `${postExternalId}|${authorRef || ""}|${text.slice(0, 80)}`;
    let hash = 5381;
    for (let i = 0; i < basis.length; i += 1) {
      hash = ((hash << 5) + hash + basis.charCodeAt(i)) >>> 0;
    }
    return `c-${hash.toString(36)}`;
  }

  function commentIdFromBand(article, bandTop, bandBottom) {
    // A reply's own permalink commonly carries BOTH `reply_comment_id` (its
    // own id) and a bare `comment_id` (its PARENT's id) on the same href.
    // Real capture data (2026-09-15) showed the previous single
    // non-prioritised regex grab whichever param happened to appear first
    // in the query string — for a reply, that was often the parent's
    // `comment_id`, giving the reply the exact same external_id as its own
    // parent. That collision silently overwrote the parent's stored
    // content with the reply's on persist (main.py upserts by external_id),
    // and could even leave a reply's parent_item_id pointing at itself.
    // Scan every link in the band for reply_comment_id first, across the
    // whole band, before ever falling back to a bare comment_id — a link
    // with ONLY comment_id (no reply_comment_id anywhere in the band) is
    // assumed to be a genuine top-level comment's own permalink.
    const hrefs = [];
    for (const link of article.querySelectorAll("a[href]")) {
      const rect = link.getBoundingClientRect();
      if (rect.top < bandTop - 2 || rect.top > bandBottom + 2) continue;
      hrefs.push(link.href || "");
    }
    for (const href of hrefs) {
      const m = href.match(/[?&]reply_comment_id=(\d+)/);
      if (m) return m[1];
    }
    for (const href of hrefs) {
      const m = href.match(/[?&]comment_id=(\d+)/);
      if (m) return m[1];
    }
    return null;
  }

  // Wider than the post-level click selectors on purpose: unlike "Ver mais"
  // on a post (a role=button control), a comment's "Responder"/"Ver mais
  // comentários"/"Ver N respostas" may just be plain styled text with no
  // ARIA role at all — real capture data (2026-09-15) showed zero comments
  // found with the role-restricted selector despite comments being clearly
  // visible on the page. Safety still comes from the exact label/regex
  // match (and NEVER_CLICK_LABELS on anything actually clicked), not from
  // requiring a specific tag/role.
  const COMMENT_CONTROL_SELECTOR = 'div[role="button"], span[role="button"], a, div, span';

  function findReplyMarkers(article, lowerBound, upperBound) {
    const raw = [];
    for (const node of article.querySelectorAll(COMMENT_CONTROL_SELECTOR)) {
      if (!isVisible(node)) continue;
      const rect = node.getBoundingClientRect();
      if (rect.top < lowerBound - 2) continue;
      if (upperBound != null && rect.top > upperBound) continue;
      // Only leaf-ish nodes: a label match on a large wrapping container
      // (whose innerText happens to end with "Responder" from a descendant)
      // would misplace the marker's own geometry. Keep the smallest node
      // that carries this exact text.
      if (node.children.length > 2) continue;
      const label = normLabel(node.innerText || node.getAttribute("aria-label") || "");
      if (!label || !REPLY_LABELS.has(label)) continue;
      // Real capture data (2026-09-15): inside a comments *dialog* (as
      // opposed to the feed article borderIndentScore was originally tuned
      // against), every single marker came back with the exact same
      // indentScore — a real reply-to-a-comment ("Ivan de Maistre" replying
      // to "Jose Maria Rodriguez Mena") got flattened to a top-level
      // "comment" like everything else, because borderIndentScore only
      // walks up 5 ancestor levels looking for an inline
      // border/margin/padding signal, and in the dialog's deeper DOM the
      // ancestor that actually carries the reply's visual indent sits
      // further up than that. A reply's own bounding box is shifted right
      // on screen no matter which CSS technique produces that (margin,
      // padding, flex/grid layout, transform) — so add the marker's own
      // viewport-relative left offset as a second, technique-agnostic
      // signal on top of the existing one, rather than trying to guess the
      // right ancestor depth.
      const indentScore = borderIndentScore(node, article) + rect.left;
      raw.push({ node, top: rect.top, bottom: rect.bottom, indentScore });
    }
    raw.sort((a, b) => a.top - b.top);

    // Real capture data (2026-09-15): Facebook often wraps "Responder" in
    // more than one matching layer at once (e.g. an outer clickable
    // container plus an inner text span, both with the exact same
    // normalised text) — without collapsing these, two or three markers can
    // land within a few pixels of each other for what is really one
    // control, shrinking the band between "comments" to near-zero or
    // negative height and making text extraction find nothing for any of
    // them. Keep one marker per vertical cluster, preferring the most
    // specific (fewest descendants) node as the geometry anchor.
    const markers = [];
    for (const candidate of raw) {
      const last = markers[markers.length - 1];
      if (last && Math.abs(candidate.top - last.top) <= 6) {
        if (candidate.node.children.length < last.node.children.length) markers[markers.length - 1] = candidate;
        continue;
      }
      markers.push(candidate);
    }
    // Debug-only: how many raw "Responder"-labelled nodes existed before
    // the 6px clustering above collapsed some of them together. Attached
    // to the array itself (not a separate return shape) so every existing
    // caller keeps working unchanged; read via `markers.rawCount` only
    // where useful for diagnostics.
    markers.rawCount = raw.length;
    return markers;
  }

  // Real capture data (2026-09-15): a 68-comment thread twice plateaued at
  // exactly 48 markers regardless of how many "Ver N respostas" clicks
  // happened (54 clicks one run, 0 the next — same 48 either way), while
  // the user's own screenshot showed 20 more comments/replies genuinely
  // below what got captured, with an uncollapsed "Ver 5 respostas" plainly
  // visible on screen. That is the signature of Facebook virtualising the
  // dialog's comment list for performance — only rendering DOM nodes for
  // content near the current scroll position — rather than any
  // click-related bug: clicking a reply-expand control only reveals more
  // of what's *already* in the DOM, it cannot pull in comments that were
  // never rendered at all. `expandCommentsAndReplies` has no way to reveal
  // those short of actually scrolling the dialog's own internal scroll
  // container (not the page — the dialog scrolls independently), which
  // nothing in this file did until now.
  //
  // Finds that container by walking up from any already-found reply marker
  // looking for the nearest scrollable ancestor, then scrolls it to the
  // bottom in a loop (waiting for either its scrollHeight to grow, i.e.
  // more content got virtualised in, or its own scroll position to reach
  // the bottom with nothing more appearing) — purely a scroll, never a
  // click, so this carries none of the click-safety concerns elsewhere in
  // this file.
  // Real capture data (2026-09-15): a 254-comment thread hit this loop's
  // old 20-round cap outright (`dialog_scroll_rounds: 20`, the exact max)
  // and came back 8 comments short of Facebook's own displayed count —
  // cut off by the cap before naturally finishing, not because there was
  // nothing left to reveal. Raised generously; the loop already exits as
  // soon as a round finds no growth and the box is already at the bottom,
  // so a higher cap only costs time on a thread that genuinely still has
  // more to load.
  async function scrollDialogToRevealAllComments(dialog, lowerBound, upperBound, maxRounds = 60) {
    const anyMarker = findReplyMarkers(dialog, lowerBound, upperBound)[0];
    let scrollBox = null;
    if (anyMarker) {
      let current = anyMarker.node.parentElement;
      while (current && current !== dialog.parentElement) {
        const style = getComputedStyle(current);
        if ((style.overflowY === "auto" || style.overflowY === "scroll") && current.scrollHeight > current.clientHeight + 10) {
          scrollBox = current;
          break;
        }
        current = current.parentElement;
      }
    }
    if (!scrollBox) {
      scrollBox = [dialog, ...dialog.querySelectorAll('div')].find((node) => {
        const style = getComputedStyle(node);
        return isVisible(node) && /^(auto|scroll)$/.test(style.overflowY) &&
          node.scrollHeight > node.clientHeight + 10;
      }) || dialog;
    }

    // Real capture data (2026-09-15): a 208-comment post converged
    // "naturally" (never hit maxRounds) after only 14 rounds, yet came back
    // with just 137 markers — a third missing, far more than the
    // handful-of-removed-comments gap seen on other large threads. A
    // single non-growing, already-at-bottom round was apparently enough to
    // conclude "done" even though Facebook was still going to load more
    // given a bit longer — a one-off slow fetch/render pause looks
    // identical to "truly finished" if only one round is checked. Require
    // several CONSECUTIVE stable rounds before believing it, not just one.
    let rounds = 0;
    let stableRounds = 0;
    const REQUIRED_STABLE_ROUNDS = 3;
    for (let i = 0; i < maxRounds; i += 1) {
      const beforeHeight = scrollBox.scrollHeight;
      const atBottomAlready = scrollBox.scrollTop + scrollBox.clientHeight >= scrollBox.scrollHeight - 4;
      scrollBox.scrollTop = scrollBox.scrollHeight;
      rounds += 1;
      await new Promise((resolve) => setTimeout(resolve, 700 + Math.random() * 500));
      const grew = scrollBox.scrollHeight > beforeHeight + 20;
      if (!grew && atBottomAlready) {
        stableRounds += 1;
        if (stableRounds >= REQUIRED_STABLE_ROUNDS) break;
      } else {
        stableRounds = 0;
      }
    }
    // Every bounds check elsewhere in this file (findReplyMarkers,
    // extractCommentBand, ...) compares raw viewport-relative
    // getBoundingClientRect() coordinates against effectiveLowerBound/
    // upperBound, computed once before any of this scrolling happened.
    // Leaving the scroll position at the bottom would push the EARLIER
    // comments' rect.top up past (or even above) that fixed reference
    // point, wrongly excluding them as "before the lower bound" once
    // markers/bands are searched for after this function returns. Scroll
    // back to the top so the whole revealed list is laid out from
    // scrollTop 0 again, matching what every downstream measurement
    // assumes. This relies on Facebook having appended/kept the newly
    // revealed comments in the DOM rather than evicted them on the way
    // back up (a reasonable assumption for the dozens-of-comments range
    // this project deals with, not true windowed virtualisation over
    // thousands of rows) — not yet live-confirmed either way.
    scrollBox.scrollTop = 0;
    await new Promise((resolve) => setTimeout(resolve, 300));
    // `rounds === maxRounds` means the loop was cut off by the cap, not
    // that it naturally converged (found nothing more to reveal) — surface
    // this explicitly so a future diagnostics.log entry says outright
    // whether the cap needs raising again, instead of having to notice the
    // coincidence by eye against the hardcoded default.
    return { scroll_rounds: rounds, hit_round_cap: rounds >= maxRounds, used_dialog_element_directly: scrollBox === dialog };
  }

  // Facebook answers a failed "load more comments/replies" request with a
  // toast ("Ocorreu um erro. Pode ter acontecido devido a um erro técnico que
  // estamos a tentar corrigir."), reproducible by hand with the extension
  // off (2026-10-27). The controls then stay on screen, and the loops below
  // used to click them again every round, up to 20 and 30 rounds per post,
  // on every post of a batch. Two signals say "Facebook is not loading it":
  // the toast itself (only looked for in alert/status/live regions, with a
  // short text, so a comment can never match), and several rounds in a row
  // where clicking grew nothing, which works in any language.
  const FACEBOOK_ERROR_RE = /ocorreu um erro|algo correu mal|something went wrong|an error occurred|une erreur s.est produite|ha ocurrido un error|se ha producido un error|ein fehler ist aufgetreten|technical error|erro t[eé]cnico/i;
  const NO_GROWTH_ROUND_LIMIT = 3;

  function facebookErrorToast() {
    for (const node of document.querySelectorAll('[role="alert"], [role="status"], [aria-live]')) {
      if (!isVisible(node)) continue;
      const text = cleanText(node.innerText || "");
      if (text && text.length < 300 && FACEBOOK_ERROR_RE.test(text)) {
        return { text: text.slice(0, 160), role: node.getAttribute("role"), tag: node.tagName };
      }
    }
    return null;
  }

  async function expandCommentsAndReplies(article, lowerBound, upperBound) {
    let loadMoreClicks = 0;
    let facebookNotLoading = false;
    let facebookErrorSample = null;
    // Called after each round of clicks. Facebook is "not loading it" when
    // its error toast is up, or when NO_GROWTH_ROUND_LIMIT rounds in a row
    // grew nothing.
    let noGrowthRounds = 0;
    function roundFailed(grew) {
      noGrowthRounds = grew ? 0 : noGrowthRounds + 1;
      const toast = facebookErrorToast();
      if (toast) facebookErrorSample = toast;
      if (toast || noGrowthRounds >= NO_GROWTH_ROUND_LIMIT) facebookNotLoading = true;
      return facebookNotLoading;
    }
    // Real capture data (2026-09-15): a 16-comment/reply thread with
    // several nested "Ver N respostas" groups still had one unexpanded
    // ("Ver 3 respostas") after 14 total clicks across the reply-expand
    // loop's old 4-round cap — expanding one group can reveal a further
    // nested one, and a long thread can need more rounds than that to
    // fully settle. Both loops already break out as soon as a round finds
    // nothing left to click, so raising the caps only costs anything on a
    // thread that genuinely still has more to reveal. Raised again
    // (2026-09-15): a 224-comment/heavily-nested-reply post came back only
    // about half found (116 markers vs a real 224) with the scroll fully
    // converged (not cut off) — the reply-expand loop's own 10-round cap is
    // the far more likely culprit on a thread this deeply nested, so both
    // caps went up again and now report explicitly whether they were the
    // one that cut things off, instead of inferring it from round counts.
    const LOAD_MORE_MAX_ROUNDS = 20;
    let hitLoadMoreCap = false;
    for (let round = 0; round < LOAD_MORE_MAX_ROUNDS; round += 1) {
      const before = postMessageLength(article);
      let clicked = 0;
      for (const node of article.querySelectorAll(COMMENT_CONTROL_SELECTOR)) {
        if (!isVisible(node)) continue;
        if (node.children.length > 2) continue;
        const rect = node.getBoundingClientRect();
        if (rect.top < lowerBound - 2) continue;
        if (upperBound != null && rect.top > upperBound) continue;
        const label = normLabel(node.innerText || node.getAttribute("aria-label") || "");
        if (!label || !LOAD_MORE_COMMENTS_LABELS.has(label)) continue;
        if (isPollControl(node)) continue;
        try {
          if (autoClick(node, "load_more_comments")) clicked += 1;
        } catch (_) {}
      }
      if (!clicked) break;
      loadMoreClicks += clicked;
      const grew = await waitForGrowth(article, before, 2000, 200);
      if (roundFailed(grew)) break;
      if (round === LOAD_MORE_MAX_ROUNDS - 1) hitLoadMoreCap = true;
    }

    noGrowthRounds = 0; // the second loop starts its own count
    let replyExpandClicks = 0;
    const REPLY_EXPAND_MAX_ROUNDS = 30;
    let hitReplyExpandCap = false;
    for (let round = 0; round < REPLY_EXPAND_MAX_ROUNDS && !facebookNotLoading; round += 1) {
      const controls = [];
      for (const node of article.querySelectorAll(COMMENT_CONTROL_SELECTOR)) {
        if (!isVisible(node)) continue;
        if (node.children.length > 2) continue;
        const rect = node.getBoundingClientRect();
        if (rect.top < lowerBound - 2) continue;
        if (upperBound != null && rect.top > upperBound) continue;
        const label = normLabel(node.innerText || node.getAttribute("aria-label") || "");
        if (!label || !EXPAND_REPLIES_RE.test(label)) continue;
        if (NEVER_CLICK_LABELS.test(label)) continue; // defence in depth
        if (isPollControl(node)) continue;
        controls.push(node);
      }
      if (!controls.length) break;
      const before = postMessageLength(article);
      let clicked = 0;
      for (const node of controls) {
        try {
          if (autoClick(node, "expand_replies")) clicked += 1;
        } catch (_) {}
      }
      if (!clicked) break;
      replyExpandClicks += clicked;
      const grew = await waitForGrowth(article, before, 2000, 200);
      if (roundFailed(grew)) break;
      if (round === REPLY_EXPAND_MAX_ROUNDS - 1) hitReplyExpandCap = true;
    }

    return {
      load_more_comment_clicks: loadMoreClicks,
      expand_reply_clicks: replyExpandClicks,
      hit_load_more_cap: hitLoadMoreCap,
      hit_reply_expand_cap: hitReplyExpandCap,
      facebook_not_loading: facebookNotLoading,
      facebook_error_sample: facebookErrorSample
    };
  }

  function commentTextWithEmoji(node) {
    if (!node.querySelector('img[alt]')) return cleanText(node.innerText);
    function read(part) {
      if (part.nodeType === 3) return part.textContent;
      if (part.nodeType !== 1) return '';
      const style = getComputedStyle(part);
      if (style.display === 'none' || style.visibility === 'hidden') return '';
      if (part.tagName === 'IMG') {
        const alt = part.getAttribute('alt') || '';
        return /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(alt) && [...alt].length <= 20 ? alt : '';
      }
      if (part.tagName === 'BR') return '\n';
      const text = [...part.childNodes].map(read).join('');
      return /^(block|flex|grid|list-item)$/.test(style.display) ? '\n' + text + '\n' : text;
    }
    return cleanText(read(node));
  }

  // A comment's or reply's own date is the link to that comment (its href has
  // `comment_id` / `reply_comment_id`): its text is the age Facebook shows
  // ("2 a", "3 sem") and its aria-label carries the exact date and time
  // ("Domingo, 19 de maio de 2024 às 21:37"). Returns { raw, iso } (iso only
  // when the exact date is there; otherwise the caller works it out from the
  // age), or null when the link is not a comment's date.
  const COMMENT_PERMALINK_RE = /[?&](?:reply_)?comment_id=\d+/;

  function commentDateFromLink(link) {
    if (!COMMENT_PERMALINK_RE.test(link?.href || "")) return null;
    const text = cleanText(link.innerText || "");
    const label = cleanText(link.getAttribute?.("aria-label") || "");
    const exact = parseExactTimestamp(label) || parseExactTimestamp(text);
    if (exact) return { raw: text || label || null, iso: exact.toISOString() };
    // Portuguese Facebook writes years as "2 a". Kept out of the general date
    // parser on purpose: the batch must keep treating that text as unreadable.
    const years = text.match(/^(\d+)\s*a$/iu);
    if (years) {
      const date = new Date();
      date.setFullYear(date.getFullYear() - Number(years[1]));
      return { raw: text, iso: date.toISOString() };
    }
    if (!parseRelativeOrAbsoluteDate(text, new Date())) return null;
    return { raw: text, iso: null };
  }

  function extractCommentBand(article, bandTop, bandBottom) {
    const textNodes = candidateMessageNodes(article, bandTop, bandBottom, commentTextWithEmoji);
    const rows = dedupeNodes(textNodes, commentTextWithEmoji)
      .map((node) => {
        const rect = node.getBoundingClientRect();
        return { text: commentTextWithEmoji(node), top: Math.round(rect.top), bottom: Math.round(rect.bottom), indent_score: 0, translation_evidence: 0 };
      })
      .filter((row) => row.text && row.top >= bandTop - 2 && row.top <= bandBottom + 2);
    // A "Responder" marker proves a real comment/reply sits in this band even
    // when nothing readable is left in it (a sticker, a GIF, a link card...).
    // Returning null here used to drop it silently, which also broke the
    // parent chain in the caller: its replies attached to the previous
    // comment at that depth (real data, col_011, 2026-10-04). The band is
    // now always returned, flagged `marker_only` when it has neither text
    // nor media, so the caller can keep the item and the chain intact.
    const markerOnly = !rows.length && !extractMediaInBounds(article, bandTop, bandBottom).length;

    const authorCandidates = [];
    let publicationRaw = null;
    let publicationIso = null;
    for (const link of article.querySelectorAll("a[href]")) {
      if (!isVisible(link)) continue;
      const rect = link.getBoundingClientRect();
      if (rect.top < bandTop - 2 || rect.top > bandBottom + 2) continue;
      const commentDate = commentDateFromLink(link);
      if (commentDate) {
        if (!publicationRaw) {
          publicationRaw = commentDate.raw;
          publicationIso = commentDate.iso;
        }
        continue;
      }
      if (canonicalPostUrl(link.href)) continue;
      const text = cleanText(link.innerText || link.getAttribute("aria-label") || "");
      if (!text || text.length > 160 || IGNORED_COMMENT_LINK_TEXT_RE.test(text)) continue;
      const href = link.href || "";
      const looksLikeTimestamp = /^\d+\s*(?:[smhdwy]|min|h|d|j|sem|w)$/iu.test(text);
      if (looksLikeTimestamp && !publicationRaw) {
        publicationRaw = text;
        const time = link.querySelector("time[datetime]") || article.querySelector("time[datetime]");
        if (time?.getAttribute("datetime")) {
          const date = new Date(time.getAttribute("datetime"));
          if (!Number.isNaN(date.getTime())) publicationIso = date.toISOString();
        }
        continue;
      }
      authorCandidates.push({
        display: text,
        href,
        top: rect.top,
        is_profile_php: /facebook\.com\/profile\.php\?/i.test(href),
        is_group_user_link: /facebook\.com\/groups\/[^/]+\/user\/\d+/i.test(href),
        is_generic_profile_link: /facebook\.com\/[A-Za-z0-9._-]+\/?(?:\?|$)/i.test(href)
          && !/\/(?:help|privacy|policies|share|watch|marketplace|groups)(?:\/|$)/i.test(href),
        before_permalink: true,
        looks_like_timestamp: false
      });
    }
    if (!publicationIso && publicationRaw) {
      const parsed = parseRelativeOrAbsoluteDate(publicationRaw, new Date());
      if (parsed && !Number.isNaN(parsed.getTime())) publicationIso = parsed.toISOString();
    }

    return {
      candidates: rows,
      author_candidates: authorCandidates,
      header_lines: authorCandidates.slice(0, 1).map((a) => a.display),
      published_raw: publicationRaw,
      published_at: publicationIso,
      marker_only: markerOnly
    };
  }

  // Real capture data (2026-09-15, via live DevTools inspection): the
  // engagement-summary row shows THREE bare numbers side by side (like ·
  // comment · share counts, e.g. "7", "4", "1") with no accompanying text
  // at all in the compact/collapsed layout — so a text match like "4
  // comentários" never appears and the previous COMMENT_COUNT_SUMMARY_RE
  // approach could never fire on this layout. Text alone also cannot tell
  // the three bare numbers apart. Facebook marks the comment icon itself
  // with a semantic, language-independent `data-ad-rendering-role`
  // attribute though ("comment_button", confirmed via live inspection) —
  // prefer that structural anchor, and keep the old text-pattern match only
  // as a fallback for any UI variant that does spell the count out.
  const COMMENT_COUNT_ICON_SELECTOR = '[data-ad-rendering-role="comment_button"]';
  const CLICKABLE_ANCESTOR_SELECTOR = 'div[role="button"], span[role="button"], a[href], [tabindex]';
  const BARE_NUMBER_RE = /^[\d][\d.,]*\s*(?:mil|k|m)?$/iu;

  // Matches Facebook's engagement-summary comment count when it IS spelled
  // out ("3 comentários", "1 comment", "12 mil comentários"...). Anchored
  // start-to-end and requiring a leading digit so it can never match the
  // bare "Comentar"/"Comment" action button itself (already covered by
  // NEVER_CLICK_LABELS as defence in depth).
  const COMMENT_COUNT_SUMMARY_RE = /^[\d][\d.,]*\s*(?:mil|k|m)?\s+(?:coment[aá]rios?|comments?|kommentare?|commentaires?)$/iu;

  // Finds the clickable control for the comment-count icon, structurally.
  // Walks up from the icon looking for the nearest ancestor that is
  // explicitly interactive (role="button"/link/tabindex); if none is found
  // within a short range, falls back to the smallest ancestor that also
  // contains the visible bare-number sibling (icon + number share one flex
  // container in real capture data) — safe to click either way since its
  // own text is just a bare number and can never match NEVER_CLICK_LABELS.
  function findCommentCountControl(article) {
    const icon = article.querySelector(COMMENT_COUNT_ICON_SELECTOR);
    if (!icon) return null;
    let node = icon;
    for (let i = 0; i < 6 && node.parentElement; i += 1) {
      node = node.parentElement;
      if (node.matches?.(CLICKABLE_ANCESTOR_SELECTOR)) return node;
    }
    node = icon;
    for (let i = 0; i < 4 && node.parentElement; i += 1) {
      node = node.parentElement;
      const numberNode = [...node.querySelectorAll('span[dir="auto"], div[dir="auto"]')]
        .find((n) => isVisible(n) && BARE_NUMBER_RE.test(normLabel(n.innerText || "")));
      if (numberNode) return node;
    }
    return null;
  }

  // Best-effort text -> number for Facebook's compact count format ("7",
  // "1,2 mil", "3.4k"). Ambiguous for a large plain number with NO suffix
  // in a locale that uses "." as a thousands separator (e.g. "12.345"
  // meaning 12345, not 12.345) — rare at the post sizes this project deals
  // with, and the raw text is always kept alongside the parsed value
  // (`*_raw` fields below) specifically so a suspect parse can be checked
  // or fixed later without having lost the original.
  function parseCompactCount(raw) {
    const text = normLabel(raw || "");
    const m = text.match(/^(\d+(?:[.,]\d+)?)\s*(mil|k|m)?$/iu);
    if (!m) return null;
    let value = parseFloat(m[1].replace(",", "."));
    if (Number.isNaN(value)) return null;
    const suffix = (m[2] || "").toLowerCase();
    if (suffix === "mil" || suffix === "k") value *= 1000;
    else if (suffix === "m") value *= 1000000;
    return Math.round(value);
  }

  // Real capture data (2026-09-15): a post's engagement-summary row shows
  // like/comment/share counts as three bare numbers side by side, left to
  // right (e.g. "7", "4", "1" for 👍/💬/➦), anchored around the same
  // comment_button control used to open the comments dialog. Requested by
  // the user (2026-09-15) as potentially useful for the study (engagement
  // volume alongside the text, relevant to SARF's social-amplification
  // angle). Read-only — never clicks anything.
  function postEngagementCounts(article) {
    const empty = { likes_raw: null, likes: null, comments_raw: null, comments: null, shares_raw: null, shares: null };
    const commentControl = findCommentCountControl(article);
    if (!commentControl) return empty;
    const commentRect = commentControl.getBoundingClientRect();
    // Real capture data (2026-09-15): the first ancestor level that
    // contains ANY bare-number sibling is not reliably the shared row with
    // ALL three counts — it can be a narrower wrapper around just the
    // comment count on its own, with the like count only appearing at a
    // level further up. Stopping at the first match found "16" (comments)
    // but left "9" (likes, confirmed present in the page's own
    // header_lines candidates) as null. Walk up further regardless and
    // keep whichever level classifies the MOST counts, rather than
    // committing to the first level that finds anything at all.
    let row = commentControl.parentElement;
    let best = empty;
    let bestScore = -1;
    for (let i = 0; i < 6 && row; i += 1) {
      const numberNodes = [...row.querySelectorAll('span[dir="auto"], div[dir="auto"]')]
        .filter((n) => isVisible(n) && BARE_NUMBER_RE.test(normLabel(n.innerText || "")))
        .map((n) => ({ rect: n.getBoundingClientRect(), text: normLabel(n.innerText || "") }))
        .sort((a, b) => a.rect.left - b.rect.left);
      if (numberNodes.length) {
        // Sorted left-to-right, so the closest node on each side of the
        // comment control (not just the first one encountered in DOM
        // order) wins — likes takes the last candidate before it, shares
        // the first candidate after it.
        let likes = null, comments = null, shares = null;
        for (const entry of numberNodes) {
          if (entry.rect.left >= commentRect.left - 4 && entry.rect.left <= commentRect.right + 4) {
            comments = comments || entry;
          } else if (entry.rect.left < commentRect.left) {
            likes = entry;
          } else if (!shares) {
            shares = entry;
          }
        }
        const score = (likes ? 1 : 0) + (comments ? 1 : 0) + (shares ? 1 : 0);
        if (score > bestScore) {
          bestScore = score;
          best = {
            likes_raw: likes ? likes.text : null,
            likes: likes ? parseCompactCount(likes.text) : null,
            comments_raw: comments ? comments.text : null,
            comments: comments ? parseCompactCount(comments.text) : null,
            shares_raw: shares ? shares.text : null,
            shares: shares ? parseCompactCount(shares.text) : null
          };
        }
      }
      row = row.parentElement;
    }
    return best;
  }

  // The comment-count control is clicked to open Facebook's comments dialog.
  // In some layouts it is (or wraps) a link to the post's page instead, and
  // following it reloads the tab (see the note at blockedLinkReason). Such a
  // control is skipped; the inline comments are read instead.
  // Facebook can change the page from its own click handler without a
  // full reload (an in-page route change). If that happens after one of the
  // extension's clicks, go straight back to the feed and report it.
  // True once the address is a post's own page in the same group: that is
  // where Facebook's comments dialog lives.
  function onPostPage(hrefBefore) {
    try {
      const before = new URL(hrefBefore);
      const group = before.pathname.match(/^\/groups\/([^/]+)/);
      if (!group) return false;
      return new RegExp(`^/groups/${group[1]}/(posts|permalink)/`).test(location.pathname);
    } catch (_) {
      return false;
    }
  }

  async function returnIfRouteChanged(hrefBefore, watchMs = 800) {
    const start = Date.now();
    while (Date.now() - start < watchMs) {
      if (location.href !== hrefBefore) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (location.href === hrefBefore) return false;
    // Facebook opens a post's comments by putting the post's own address in
    // the bar, without leaving the page, and closes them by going back.
    // Treating that as the tab leaving the feed undid the click right after
    // making it, so every post came back with no comments and the batch
    // stopped after two of them (2026-12-03, builds 2-6).
    if (onPostPage(hrefBefore)) return false;
    console.warn("ResearchWeave: a click took the tab to", location.href, "- going back to the feed. Last automatic click:", JSON.stringify(lastAutoClick));
    history.back();
    const backStart = Date.now();
    while (location.href !== hrefBefore && Date.now() - backStart < 8000) {
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    await new Promise((resolve) => setTimeout(resolve, 1200)); // let the feed re-render
    return true;
  }

  function navigatingLinkOf(node) {
    if (!node) return null;
    const sel = 'a[href], [role="link"]';
    const candidates = [node.closest?.(sel), ...(node.querySelectorAll?.(sel) || [])].filter(Boolean);
    return candidates.find((link) => !link.hasAttribute("href") || blockedLinkReason(link)) || null;
  }

  function clickCommentCountSummary(article) {
    // The structural route (nearest clickable ancestor of the comment icon)
    // is the only one that works in Chrome's current group layout: there is
    // no spelled-out "N comentários" control at all, just the icon and a
    // bare number, so the text route below finds nothing (checked against
    // the live group, 2026-12-03). It was switched off earlier that day
    // after a click took the tab to a member's profile; instead of losing
    // the comments entirely, the control is now checked before it is
    // clicked: it must not be or sit inside a link, and its own text must
    // be the bare count (or nothing), never a name or any other label.
    const structural = findCommentCountControl(article);
    const structuralLabel = structural ? normLabel(structural.innerText || structural.getAttribute("aria-label") || "") : "";
    const structuralSafe = !!structural &&
      !navigatingLinkOf(structural) &&
      (!structuralLabel || BARE_NUMBER_RE.test(structuralLabel)) &&
      !NEVER_CLICK_LABELS.test(structuralLabel);
    if (structural && !structuralSafe) {
      console.info("ResearchWeave: the comment-count control was not safe to click:", JSON.stringify({ label: structuralLabel.slice(0, 60), link: !!navigatingLinkOf(structural) }));
    }
    if (structuralSafe && !isPollControl(structural)) {
      try {
        if (autoClick(structural, "comment_count_structural")) return { clicked: true, strategy: "structural" };
      } catch (_) {
        // fall through to the text-based attempt below
      }
    }
    for (const node of article.querySelectorAll(COMMENT_CONTROL_SELECTOR)) {
      if (!isVisible(node)) continue;
      if (node.children.length > 2) continue;
      const label = normLabel(node.innerText || node.getAttribute("aria-label") || "");
      if (!label || NEVER_CLICK_LABELS.test(label)) continue;
      if (!COMMENT_COUNT_SUMMARY_RE.test(label)) continue;
      if (isPollControl(node)) continue;
      if (navigatingLinkOf(node)) return { clicked: false, strategy: "skipped_navigating_link" };
      try {
        if (!autoClick(node, "comment_count_text")) return { clicked: false, strategy: "skipped_navigating_link" };
        return { clicked: true, strategy: "text" };
      } catch (_) {
        return { clicked: false, strategy: null };
      }
    }
    return { clicked: false, strategy: null };
  }

  // Real capture data (2026-09-15): clicking the comment-count control opens
  // Facebook's own dedicated comments dialog (role="dialog", "Todos os
  // comentários"/"All comments") containing ONLY this post's comments,
  // cleanly separated from the feed — no contamination with the next post,
  // no ambiguity about where the post's own content ends. Detected
  // structurally (a role="dialog" that was not present before the click)
  // rather than by any Facebook-specific class name, so it survives layout
  // changes.
  function dialogMatchesPost(node, postExternalId) {
    return [...node.querySelectorAll('a[href]')].some((link) =>
      postIdFromUrl(canonicalPostUrl(link.href) || '') === postExternalId);
  }

  async function waitForNewDialog(existingDialogs, timeoutMs = 10000, intervalMs = 150, postExternalId = null) {
    const deadline = Date.now() + timeoutMs;
    let previous = null;
    let stableSince = 0;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
      let ready = null;
      for (const node of document.querySelectorAll('[role="dialog"]')) {
        if (!node.isConnected || !isVisible(node)) continue;
        if (existingDialogs.has(node) && !dialogMatchesPost(node, postExternalId)) continue;
        if (!cleanText(node.innerText)) continue;
        const icon = node.querySelector(COMMENT_COUNT_ICON_SELECTOR);
        // Comments may only be inserted after scrolling. An existing
        // post link or engagement anchor is enough to start that step.
        if (!icon && !dialogMatchesPost(node, postExternalId)) continue;
        ready = node;
        break;
      }
      if (!ready) { previous = null; stableSince = 0; continue; }
      if (ready !== previous) { previous = ready; stableSince = Date.now(); }
      if (Date.now() - stableSince >= 450) return ready;
    }
    return null;
  }

  const CLOSE_DIALOG_LABELS = /^(fechar|close|fermer|schließen|schliessen|cerrar)$/iu;

  // Best-effort cleanup so the researcher's feed view is restored after
  // extraction — not on the critical path for the data already captured.
  // Escape is the standard, universal way to dismiss an accessible dialog;
  // an explicit close-labeled control is tried only if that didn't work,
  // gated the same way as every other click in this file (exact label
  // match, NEVER_CLICK_LABELS as defence in depth via the closed label set
  // itself never overlapping a social action).
  // The address the collection started on. Facebook opens the comments of
  // a post by changing the address to the post's own (same page), and
  // closes it by going back to this one. Both the navigation guard and the
  // dialog-closing code below need to know it: going back here is the
  // collection working normally, not the tab leaving the feed.
  let batchHomeUrl = null;
  const pathOf = (value) => {
    try {
      return new URL(value, location.href).pathname.replace(/\/+$/, "");
    } catch (_) {
      return null;
    }
  };

  async function closeCommentDialog(dialog) {
    const gone = () => !document.body.contains(dialog) || !isVisible(dialog);
    const waitGone = async (ms) => {
      const start = Date.now();
      while (Date.now() - start < ms) {
        if (gone()) return true;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return gone();
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      // One Escape per try, sent to the dialog only: it bubbles up to the
      // document by itself. It used to be sent to the dialog and then again
      // to the document, so Facebook received it twice per try. When
      // Facebook closes the dialog with a "back" step in the tab's history,
      // the extra Escape went back once more and the tab left the group for
      // the page it had shown before (2026-12-03: Gmail, then a member's
      // profile). The wait before the next try is long enough for that
      // "back" to finish, so a slow close is not taken for a failed one.
      lastAutoClick = { where: "escape_dialog", tag: "KEY", role: null, href: null, label: "Escape", at: Date.now() };
      try {
        for (const type of ["keydown", "keyup"]) {
          dialog.dispatchEvent(new KeyboardEvent(type, { key: "Escape", code: "Escape", keyCode: 27, bubbles: true }));
        }
      } catch (_) {}
      if (await waitGone(1200)) return true;
      for (const node of dialog.querySelectorAll('[aria-label], div[role="button"], span[role="button"], a')) {
        if (!isVisible(node)) continue;
        const label = normLabel(node.getAttribute("aria-label") || node.innerText || "");
        if (!label || !CLOSE_DIALOG_LABELS.test(label)) continue;
        try { autoClick(node, "close_dialog"); } catch (_) {}
        break;
      }
      if (await waitGone(900)) return true;
    }
    // Facebook did not take the Escape: close the dialog the way Facebook
    // itself does, with one "back" step. Only from the post's own address
    // (the dialog put it there), never from the feed, so this can never
    // take the tab out of the group.
    if (batchHomeUrl && location.href !== batchHomeUrl && /\/(posts|permalink)\//.test(location.pathname)) {
      lastAutoClick = { where: "back_to_close_dialog", tag: "HISTORY", role: null, href: location.pathname.slice(0, 160), label: "back", at: Date.now() };
      console.info("ResearchWeave: closing the post window with a back step, as Facebook does.");
      try { history.back(); } catch (_) {}
      if (await waitGone(2000)) return true;
    }
    return gone();
  }

  function openDialogs() {
    return [...document.querySelectorAll('[role="dialog"]')].filter((node) => node.isConnected && isVisible(node));
  }

  // Closes every dialog that was not open in `before` (and is not `keep`):
  // whatever a click opened that the collection did not mean to open, such as
  // a poll's list of voters (2026-11-14). A dialog left open covers the page
  // and stops it scrolling, so a batch would carry on blind, or report "end
  // of the visible feed". Returns the dialogs that are STILL open.
  async function closeNewDialogs(before, keep = null) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const extra = openDialogs().filter((node) => !before.has(node) && node !== keep);
      if (!extra.length) return [];
      for (const node of extra) await closeCommentDialog(node);
    }
    return openDialogs().filter((node) => !before.has(node) && node !== keep);
  }

  // Skip past the dialog's own engagement-count row (mirrors the feed
  // card's like/comment/share row, including the same comment_button
  // anchor) so band 0 doesn't pull in that row's bare numbers as if they
  // were comment text. The "Todos os comentários"/sort-order header just
  // below it may still leak into band 0 as a stray short candidate; left
  // alone for now since the longest-text heuristic in extractCommentBand
  // already prefers real comment text over a short label — revisit only if
  // a live test shows it actually wins selection.
  // Real capture data (2026-09-15): on a heavily-commented, media-rich post
  // (68 comments, many with their own images/avatars), a first attempt
  // measured this immediately after the dialog element appeared and found
  // no comment_button icon inside it yet (still rendering), falling back to
  // the crude `top + 80` estimate — which landed inside the POST's own
  // caption/translation-controls, not the comment list, producing
  // marker_count: 0 even though the dialog itself was the right one
  // (`dialog_has_all_comments_label` was true). A second attempt moments
  // later succeeded (48/48) with no code change, confirming this is a
  // load-timing race, not a wrong-dialog problem. Poll for the icon the
  // same way waitForGrowth polls for content growth, instead of trusting
  // one immediate read.
  async function dialogCommentsLowerBound(dialog, timeoutMs = 1500, intervalMs = 150) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const icon = dialog.querySelector(COMMENT_COUNT_ICON_SELECTOR);
      if (icon) return icon.getBoundingClientRect().bottom + 8;
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    return dialog.getBoundingClientRect().top + 80;
  }

  // Debug-only dump for when comment/reply markers ARE found but every band
  // between them yields zero candidates (a real capture, 2026-09-15, showed
  // this on a 13-comment/24-reply-expansion thread: markers found, all 13
  // bands empty) — candidateMessageNodes() applies filters (visibility,
  // inside an <a>/button/nav/form ancestor, header/contentEnd bounds) that a
  // normal diagnostics.marker_bands entry can't see past. Ignores those
  // filters (except the band-geometry bounds) so the next real capture shows
  // exactly which one is rejecting everything, instead of guessing blind.
  function diagnoseEmptyCommentBand(root, bandTop, bandBottom) {
    const samples = [];
    for (const node of root.querySelectorAll('div[dir="auto"], span[dir="auto"]')) {
      if (samples.length >= 20) break;
      const rect = node.getBoundingClientRect();
      if (rect.bottom < bandTop - 4 || rect.top > bandBottom + 4) continue;
      const text = cleanText(node.innerText);
      samples.push({
        text: text.slice(0, 60),
        text_len: text.length,
        top: Math.round(rect.top),
        bottom: Math.round(rect.bottom),
        visible: isVisible(node),
        inside_anchor_or_button: !!node.closest("a, button, [role='button'], nav, form")
      });
    }
    return samples;
  }

  // Returns { items, diagnostics }. items is [{ external_id, item_type,
  // parent_external_id, published_raw, published_at, raw_capture }, ...].
  // Never throws — any internal failure yields fewer comments rather than
  // breaking post collection. diagnostics is sent back to the popup so a
  // zero-comment result on a post that visibly has comments can be
  // diagnosed from data/diagnostics.log instead of guessing blind.
  async function extractCommentsAndReplies(article, postExternalId, lowerBound) {
    const diagnostics = { lower_bound: Math.round(lowerBound), marker_count: 0, band_count: 0, error: null };
    let dialog = null;
    try {
      // findCommentSearchRoot is cheap and purely structural (no click
      // needed), so compute it up front — used both as the growth-baseline
      // scope for the comment-count click below and as the fallback search
      // root if no dialog ends up opening.
      const fallbackRoot = findCommentSearchRoot(article);
      const beforeClickLength = postMessageLength(fallbackRoot);

      // Prefer Facebook's own dedicated comments dialog when the
      // comment-count click opens one (see clickCommentCountSummary /
      // waitForNewDialog) — it contains ONLY this post's comments, so none
      // of the feed-DOM contamination workarounds below are needed for it.
      const dialogsBefore = new Set(document.querySelectorAll('[role="dialog"]'));
      const reusable = [...dialogsBefore].find((node) =>
        node.isConnected && isVisible(node) && dialogMatchesPost(node, postExternalId));
      const hrefBeforeSummaryClick = location.href;
      const summaryClick = reusable ? { clicked: false, strategy: 'reuse_matching_dialog' } : clickCommentCountSummary(article);
      diagnostics.comment_count_summary_clicked = summaryClick.clicked;
      diagnostics.comment_count_summary_strategy = summaryClick.strategy;
      if (summaryClick.clicked && await returnIfRouteChanged(hrefBeforeSummaryClick)) {
        diagnostics.partial = true;
        diagnostics.error = 'comment_click_left_feed';
        return { items: [], diagnostics };
      }
      if (summaryClick.clicked || reusable) {
        dialog = await waitForNewDialog(dialogsBefore, 10000, 150, postExternalId);
        if (!dialog) {
          diagnostics.partial = true;
          diagnostics.error = 'comments_not_ready';
          // The click may have opened some other dialog; do not leave it there.
          diagnostics.stray_dialogs_left = (await closeNewDialogs(dialogsBefore)).length;
          return { items: [], diagnostics };
        }
      }
      diagnostics.comment_dialog_opened = !!dialog;

      let root, upperBound, effectiveLowerBound;
      if (dialog) {
        root = dialog;
        upperBound = null;
        effectiveLowerBound = await dialogCommentsLowerBound(dialog);
        diagnostics.used_dialog = true;
        // `diagnostics.lower_bound` (set above, from the function's own
        // `lowerBound` parameter) reflects the feed-fallback bound only —
        // misleading once a dialog opens, since that path never uses it.
        // Surface the bound actually in effect here explicitly.
        diagnostics.effective_lower_bound = Math.round(effectiveLowerBound);
        // Real capture data (2026-09-15): a heavily-commented post (68
        // comments, per the user) with a large attached image ended up
        // with marker_count 0 — and the text found below the bound was the
        // POST's own caption ("Ver mais"/"Ver original" controls included),
        // not comment content. That means the detected role="dialog" was
        // very likely NOT the comments dialog at all (most plausibly a
        // photo/media lightbox opened instead — Facebook renders those as
        // role="dialog" too — if the structural click grabbed a different
        // ancestor for a post whose engagement row sits close to an
        // attached image). Dump enough of the dialog's own identity to
        // tell dialogs apart on the next round instead of guessing blind.
        diagnostics.dialog_sample_text = cleanText(dialog.innerText || "").slice(0, 300);
        diagnostics.dialog_has_all_comments_label = /todos os coment|all comments|tous les commentaires|alle kommentare|todos los comentarios/i.test(
          dialog.innerText || ""
        );
        diagnostics.dialog_media_count = dialog.querySelectorAll("img, video").length;
      } else {
        // Real capture data (2026-09-15): comments are not reliably
        // descendants of the post's own [role="article"] in a group feed —
        // a real collection found zero content below the article's own
        // bottom edge despite comments being clearly rendered on screen.
        // Search a wider root instead (typically the post's "card"
        // wrapper), bounded below by the next post's own article so it can
        // never bleed into a different post's comments.
        root = fallbackRoot;
        upperBound = findNextArticleTop(root, article);
        effectiveLowerBound = lowerBound;
        diagnostics.used_dialog = false;
        diagnostics.used_wider_root = root !== article;
        diagnostics.upper_bound = upperBound != null ? Math.round(upperBound) : null;
        // Full picture of every role="article" this decision was based on,
        // not just the one chosen as "the next post" — the fastest way to
        // tell whether individual comments carry role="article" too (in
        // which case they should not need to appear here at all, since
        // findNextArticleTop already requires a real gap) or something else
        // is going on.
        diagnostics.all_articles_in_root = [...root.querySelectorAll('[role="article"]')]
          .map((el) => {
            const r = el.getBoundingClientRect();
            return { top: Math.round(r.top), bottom: Math.round(r.bottom), is_post_article: el === article };
          })
          .sort((a, b) => a.top - b.top);

        if (summaryClick.clicked) {
          diagnostics.comment_count_summary_grew = await waitForGrowth(root, beforeClickLength, 2000, 200);
        }
      }

      if (dialog) {
        const scrollResult = await scrollDialogToRevealAllComments(root, effectiveLowerBound, upperBound);
        diagnostics.dialog_scroll_rounds = scrollResult.scroll_rounds;
        diagnostics.dialog_scroll_hit_round_cap = scrollResult.hit_round_cap;
        diagnostics.dialog_scroll_used_dialog_directly = scrollResult.used_dialog_element_directly;
      }

      const expansion = await expandCommentsAndReplies(root, effectiveLowerBound, upperBound);
      diagnostics.expansion = expansion;
      if (expansion.facebook_not_loading) {
        // What is on screen is still read below, but it is known to be
        // incomplete.
        diagnostics.partial = true;
        diagnostics.error = "facebook_not_loading_replies";
      }
      const markers = findReplyMarkers(root, effectiveLowerBound, upperBound);
      if (dialog && (!dialog.isConnected || !isVisible(dialog))) {
        diagnostics.partial = true;
        diagnostics.error = 'comments_dialog_replaced';
        return { items: [], diagnostics };
      }
      diagnostics.marker_count = markers.length;
      diagnostics.raw_marker_count_before_clustering = markers.rawCount;
      if (!markers.length) {
        diagnostics.partial = true;
        // Distinguish "nothing below this point at all" (comments likely
        // not rendered/scrolled into the DOM yet) from "content is there
        // but nothing matched the expected Responder-style label".
        const rootRect = root.getBoundingClientRect();
        let belowCount = 0;
        const belowSamples = [];
        for (const node of root.querySelectorAll('div[dir="auto"], span[dir="auto"]')) {
          if (!isVisible(node)) continue;
          const rect = node.getBoundingClientRect();
          if (rect.top < effectiveLowerBound - 2) continue;
          if (upperBound != null && rect.top > upperBound) continue;
          belowCount += 1;
          if (belowSamples.length < 12) {
            belowSamples.push({ top: Math.round(rect.top), text: cleanText(node.innerText).slice(0, 60) });
          }
        }
        diagnostics.root_bottom = Math.round(rootRect.bottom);
        diagnostics.dir_auto_nodes_below_lower_bound = belowCount;
        diagnostics.text_samples_below_lower_bound = belowSamples;
        if (dialog) diagnostics.comment_dialog_closed = await closeCommentDialog(dialog);
        return { items: [], diagnostics };
      }

      // Determine each marker's nesting depth (0 = top-level comment, 1 =
      // reply to a comment, 2 = reply to a reply, ...) by clustering
      // indentScore values instead of a flat two-level in/out-of comment
      // split. Real capture data (2026-09-15), confirmed against the
      // actual rendered thread via screenshots: a Facebook comments dialog
      // can nest at least 3 levels deep (Jose Maria's comment → Ivan's
      // reply to it → Jose Maria's own reply to THAT reply), and the old
      // flat model attached every reply straight to the last top-level
      // comment, mis-parenting deeper replies and, worse, contributing to
      // external_id collisions when a deep reply's real parent should have
      // been another reply, not the top-level comment.
      const distinctScores = [];
      for (const m of markers) {
        if (!distinctScores.some((s) => Math.abs(s - m.indentScore) <= 5)) distinctScores.push(m.indentScore);
      }
      distinctScores.sort((a, b) => a - b);
      const depthOf = (score) => {
        const idx = distinctScores.findIndex((s) => Math.abs(s - score) <= 5);
        return idx < 0 ? 0 : idx;
      };

      const results = [];
      // lastExternalIdAtDepth[d] = external_id of the most recent item seen
      // at depth d, i.e. the correct parent for the next item at depth d+1.
      const lastExternalIdAtDepth = [];
      diagnostics.marker_bands = [];

      for (let i = 0; i < markers.length; i += 1) {
        const bandTop = i === 0 ? effectiveLowerBound : markers[i - 1].bottom;
        const bandBottom = markers[i].top;
        const band = extractCommentBand(root, bandTop, bandBottom);
        const depth = depthOf(markers[i].indentScore);
        diagnostics.marker_bands.push({
          index: i,
          band_top: Math.round(bandTop),
          band_bottom: Math.round(bandBottom),
          band_height: Math.round(bandBottom - bandTop),
          marker_indent_score: Math.round(markers[i].indentScore * 10) / 10,
          depth,
          found_text: !band.marker_only,
          candidate_count: band.candidates.length
        });
        if (band.marker_only) {
          // Real capture data (2026-09-15): a 224-comment post came back
          // 6 bands short of its own marker_count, on top of a separate
          // marker_count-vs-Facebook-total gap. The existing
          // diagnoseEmptyCommentBand() dump only ever ran when EVERY band
          // was empty; a handful of empty bands mixed in with mostly
          // successful ones had no equivalent, so there was no way to see
          // why. Capture a few real samples (capped, not one per empty
          // band, to keep the log entry a sane size on a thread this long).
          if (!diagnostics.empty_band_samples) diagnostics.empty_band_samples = [];
          if (diagnostics.empty_band_samples.length < 3) {
            diagnostics.empty_band_samples.push({
              index: i,
              band_top: Math.round(bandTop),
              band_bottom: Math.round(bandBottom),
              sample: diagnoseEmptyCommentBand(root, bandTop, bandBottom)
            });
          }
          // Deliberately no `continue`: the marker is a real comment/reply,
          // so it is still emitted below (empty, flagged marker_only) and
          // the parent chain advances through it like any other item.
        }

        const isReply = depth > 0;
        const authorRef = band.author_candidates[0]?.href || band.author_candidates[0]?.display || null;
        const primaryText = band.candidates
          .slice()
          .sort((a, b) => b.text.length - a.text.length)[0]?.text || "";
        const explicitId = commentIdFromBand(root, bandTop, bandBottom);
        const externalId = explicitId || stableCommentId(postExternalId, authorRef, primaryText);
        const parentExternalId = isReply ? (lastExternalIdAtDepth[depth - 1] || postExternalId) : postExternalId;
        lastExternalIdAtDepth[depth] = externalId;
        // Drop any stale deeper entries: once the thread returns to a
        // shallower depth, a later item at a depth greater than this one
        // must chain from THIS item, never from an unrelated deeper reply
        // left over from an earlier, already-closed sub-thread.
        lastExternalIdAtDepth.length = depth + 1;

        results.push({
          external_id: externalId,
          item_type: isReply ? "reply" : "comment",
          parent_external_id: parentExternalId,
          published_raw: band.published_raw,
          published_at: band.published_at,
          raw_capture: {
            candidates: band.candidates,
            translation_markers: [],
            author_candidates: band.author_candidates,
            header_lines: band.header_lines,
            marker_only: band.marker_only
          },
          media: extractMediaInBounds(root, bandTop, bandBottom)
        });
      }
      diagnostics.band_count = results.length;
      diagnostics.marker_only_count = results.filter((r) => r.raw_capture.marker_only).length;
      if (results.length > 0 && diagnostics.marker_only_count === results.length) {
        diagnostics.empty_band_sample = diagnoseEmptyCommentBand(root, effectiveLowerBound, markers[0].top);
      }
      if (dialog) diagnostics.comment_dialog_closed = await closeCommentDialog(dialog);
      return { items: results, diagnostics };
    } catch (error) {
      diagnostics.partial = true;
      diagnostics.error = error?.message || String(error);
      console.warn("ResearchWeave: comment/reply extraction failed; the post itself was still collected.", error);
      if (dialog) {
        try { diagnostics.comment_dialog_closed = await closeCommentDialog(dialog); } catch (_) {}
      }
      return { items: [], diagnostics };
    }
  }

  async function extractOneVisiblePost() {
    const groupUrl = canonicalGroupUrl();
    if (!groupUrl) {
      return { ok: false, error: "not_facebook_group", message: "Open a Facebook group page first." };
    }
    const candidates = findCandidates();
    if (!candidates.length) {
      return {
        ok: false,
        error: "no_visible_post",
        message: "No visible Facebook group post with a permalink could be detected. Scroll until a post is clearly visible and try again."
      };
    }

    const chosen = candidates[0];
    const dialogsBeforeCollection = new Set(openDialogs());
    const expansion = await expandPost(chosen.article, chosen.permalinkEntry);
    const permalinkEntry = choosePermalink(chosen.article) || chosen.permalinkEntry;
    const rowsInfo = selectMessageBlocks(chosen.article, permalinkEntry);
    if (!rowsInfo.rows.length && !rowsInfo.sharedContent?.length) {
      const { headerBottom, contentEnd: estimatedContentEnd, widened } = contentClickBounds(chosen.article, permalinkEntry);
      // Mirror selectMessageBlocks()'s own bound exactly, so this diagnostic
      // reflects what extraction actually used, not the pre-structural-fix
      // media-top estimate (real bug, 2026-09-16: this recompute used to
      // report a narrow, already-superseded bound, misleading debugging).
      const structuralLowerBound = postContentLowerBound(chosen.article, headerBottom);
      const contentEnd = structuralLowerBound != null ? structuralLowerBound : estimatedContentEnd;
      const diagnostics = diagnoseNoCandidates(chosen.article, headerBottom, contentEnd);
      diagnostics.bounds_widened = widened;
      diagnostics.article_rect = (() => {
        const r = chosen.article.getBoundingClientRect();
        return { top: Math.round(r.top), bottom: Math.round(r.bottom), height: Math.round(r.height) };
      })();
      console.warn("ResearchWeave: no candidate message text found.", diagnostics);
      return {
        ok: false,
        error: "no_message_text",
        message: "The post was detected, but ResearchWeave could not isolate any candidate message text yet. Diagnostics were printed to this tab's browser console (press F12 → Console).",
        diagnostics
      };
    }

    const publication = extractPublicationExact(chosen.article, permalinkEntry);
    const authorInfo = gatherAuthorCandidates(chosen.article, permalinkEntry, rowsInfo.rows, publication.raw, rowsInfo.sharedRoots);
    const permalink = permalinkEntry.permalink;
    const postExternalId = postIdFromUrl(permalink);

    // Real capture data (2026-09-15): neither the tallest message
    // candidate's own bottom edge nor the media/height-based `contentEnd`
    // estimate reliably marks "post content ends here, comments begin" for
    // a short post whose comment section renders inside the same
    // [role="article"] — both let comment text leak into what the post
    // itself considered its own candidates. The post's own action row
    // ("Comentar"/"Comment") is a much tighter, structural boundary; fall
    // back to `contentEnd` only when that row cannot be found at all.
    const { headerBottom: postHeaderBottom, contentEnd: postContentEnd } = contentClickBounds(chosen.article, permalinkEntry);
    const actionBarTop = postContentLowerBound(chosen.article, postHeaderBottom);
    const lowerBound = actionBarTop ?? postContentEnd ?? chosen.article.getBoundingClientRect().bottom;
    const commentsResult = await extractCommentsAndReplies(chosen.article, postExternalId, lowerBound);
    console.info("ResearchWeave: comment/reply extraction diagnostics.", commentsResult.diagnostics);
    await closeNewDialogs(dialogsBeforeCollection);

    return {
      ok: true,
      group_url: groupUrl,
      group_name: groupName(),
      browser_extension_version: RW_VERSION,
      post: {
        external_id: postExternalId,
        source_url: permalink,
        published_raw: publication.raw,
        published_at: publication.iso,
        page_title: document.title || null,
        candidate_count: candidates.length,
        parser_version: RW_VERSION,
        raw_capture: rawCapture(chosen.article, rowsInfo, expansion, permalinkEntry, authorInfo),
        media: extractMediaInBounds(chosen.article, postHeaderBottom, lowerBound)
      },
      comments: commentsResult.items,
      comments_diagnostics: commentsResult.diagnostics
    };
  }

  // ---------------------------------------------------------------------
  // Batch (date-range) collection.
  //
  // Increment 1: posts only, no comments/replies yet. The researcher gives
  // a from/to date; this walks the group feed (which Facebook renders
  // newest-first) top to bottom, scrolling at a human-like pace, reading
  // each post's date BEFORE doing any expensive expansion/click work, and
  // stops on its own once it has scrolled past the requested range.
  //
  // This is the least-proven part of the whole extension: unlike the
  // single-post path, it has not been exercised against a live, long
  // Facebook feed. Treat the stop conditions and date parsing as a first
  // draft to be corrected from real diagnostics, not as settled behaviour.
  // ---------------------------------------------------------------------

  const MONTHS_PT = {
    "janeiro": 0, "fevereiro": 1, "março": 2, "marco": 2, "abril": 3, "maio": 4, "junho": 5,
    "julho": 6, "agosto": 7, "setembro": 8, "outubro": 9, "novembro": 10, "dezembro": 11
  };
  const MONTHS_EN = {
    "january": 0, "february": 1, "march": 2, "april": 3, "may": 4, "june": 5,
    "july": 6, "august": 7, "september": 8, "october": 9, "november": 10, "december": 11
  };

  // "Sábado, 18 de maio de 2024 às 19:57", "Saturday, May 18, 2024 at 7:57 PM"
  // or "18 May 2024 at 19:57" -> a local Date, or null. Needs the year and the
  // time of day; anything else is not an exact timestamp.
  function parseExactTimestamp(text) {
    const value = cleanText(text || "").toLowerCase();
    if (!value) return null;
    const build = (year, month, day, hourText, minuteText, meridiem) => {
      let hour = Number(hourText);
      const minute = Number(minuteText);
      if (meridiem) {
        if (hour < 1 || hour > 12) return null;
        hour = (hour % 12) + (meridiem === "pm" ? 12 : 0);
      }
      if (hour > 23 || minute > 59) return null;
      const date = new Date(year, month, day, hour, minute);
      return date.getFullYear() === year && date.getMonth() === month && date.getDate() === day ? date : null;
    };
    let m = value.match(/^(?:[\p{L}-]+,\s*)?(\d{1,2})\s+de\s+(\p{L}+)\s+de\s+(\d{4})\s+às\s+(\d{1,2}):(\d{2})$/u);
    if (m && MONTHS_PT[m[2]] != null) return build(Number(m[3]), MONTHS_PT[m[2]], Number(m[1]), m[4], m[5], null);
    m = value.match(/^(?:[a-z-]+,\s*)?([a-z]+)\s+(\d{1,2}),?\s+(\d{4})\s+at\s+(\d{1,2}):(\d{2})\s*([ap]m)?$/u);
    if (m && MONTHS_EN[m[1]] != null) return build(Number(m[3]), MONTHS_EN[m[1]], Number(m[2]), m[4], m[5], m[6] || null);
    m = value.match(/^(?:[a-z-]+,\s*)?(\d{1,2})\s+([a-z]+)\s+(\d{4})\s+at\s+(\d{1,2}):(\d{2})\s*([ap]m)?$/u);
    if (m && MONTHS_EN[m[2]] != null) return build(Number(m[3]), MONTHS_EN[m[2]], Number(m[1]), m[4], m[5], m[6] || null);
    return null;
  }

  // Best-effort parser for what a Facebook permalink/timestamp shows when
  // there is no machine-readable `datetime` attribute: a relative form
  // ("23 h", "5 d", "2 sem") for recent posts, or an absolute PT/EN form
  // ("7 de setembro às 18:37", "September 7 at 6:37 PM") for older ones.
  // Returns a Date, or null when the text does not match anything known —
  // callers must treat null as "cannot place this post in the range" and
  // skip it rather than guess.
  function parseRelativeOrAbsoluteDate(raw, now) {
    // A leading weekday ("sábado, 18 de maio de 2024 às 19:57") is dropped.
    const text = cleanText(raw).toLowerCase().replace(/^[\p{L}-]+,\s*(?=\d|\p{L}+\s+\d)/u, "");
    if (!text) return null;
    const reference = now || new Date();

    if (/^(agora|agora mesmo|just now|now)$/u.test(text)) return new Date(reference.getTime());

    let m = text.match(/^(\d+)\s*(min|mins|minutos?|m|h|horas?|d|dias?|sem|semanas?|w|wk|weeks?|m[eê]s|meses|mo|months?|ano|anos|y|yr|yrs|years?)\.?$/u);
    if (m) {
      const n = Number(m[1]);
      const unit = m[2];
      const date = new Date(reference.getTime());
      if (unit === "m" || unit.startsWith("min")) date.setMinutes(date.getMinutes() - n);
      else if (unit === "h" || unit.startsWith("hora")) date.setHours(date.getHours() - n);
      else if (unit === "d" || unit.startsWith("dia")) date.setDate(date.getDate() - n);
      else if (unit.startsWith("sem") || unit === "w" || unit === "wk" || unit.startsWith("week")) date.setDate(date.getDate() - n * 7);
      else if (unit.startsWith("mês") || unit.startsWith("mes") || unit === "mo" || unit.startsWith("month")) date.setMonth(date.getMonth() - n);
      else if (unit.startsWith("ano") || unit === "y" || unit === "yr" || unit === "yrs" || unit.startsWith("year")) date.setFullYear(date.getFullYear() - n);
      else return null;
      return date;
    }

    // "7 de setembro às 18:37" / "7 de setembro de 2026 às 18:37"
    m = text.match(/^(\d{1,2})\s+de\s+([a-zçãéóú]+)(?:\s+de\s+(\d{4}))?(?:\s+às\s+(\d{1,2}):(\d{2}))?/u);
    if (m && MONTHS_PT[m[2]] != null) {
      const day = Number(m[1]);
      const month = MONTHS_PT[m[2]];
      const year = m[3] ? Number(m[3]) : reference.getFullYear();
      const hour = m[4] ? Number(m[4]) : 0;
      const minute = m[5] ? Number(m[5]) : 0;
      let date = new Date(year, month, day, hour, minute);
      if (!m[3] && date.getTime() > reference.getTime() + 24 * 3600 * 1000) {
        date = new Date(year - 1, month, day, hour, minute);
      }
      return date;
    }

    // "September 7" / "September 7, 2026" / "7 September" (best effort; time of day ignored)
    m = text.match(/^([a-z]+)\s+(\d{1,2})(?:,\s*(\d{4}))?/u);
    if (m && MONTHS_EN[m[1]] != null) {
      const month = MONTHS_EN[m[1]];
      const day = Number(m[2]);
      const year = m[3] ? Number(m[3]) : reference.getFullYear();
      let date = new Date(year, month, day);
      if (!m[3] && date.getTime() > reference.getTime() + 24 * 3600 * 1000) {
        date = new Date(year - 1, month, day);
      }
      return date;
    }
    m = text.match(/^(\d{1,2})\s+([a-z]+)(?:,?\s*(\d{4}))?/u);
    if (m && MONTHS_EN[m[2]] != null) {
      const month = MONTHS_EN[m[2]];
      const day = Number(m[1]);
      const year = m[3] ? Number(m[3]) : reference.getFullYear();
      let date = new Date(year, month, day);
      if (!m[3] && date.getTime() > reference.getTime() + 24 * 3600 * 1000) {
        date = new Date(year - 1, month, day);
      }
      return date;
    }

    return null;
  }

  // Every [role="article"] with a usable permalink, in DOCUMENT order (top
  // to bottom), which for a group feed matches newest-to-oldest. Unlike
  // findCandidates() (used by the single-post button), this does not sort
  // by visible size — batch collection needs feed order, not "biggest on
  // screen right now".
  function findAllArticlesInDocumentOrder() {
    const articles = [...document.querySelectorAll('[role="article"]')];
    const results = [];
    for (const article of articles) {
      const permalinkEntry = choosePermalink(article);
      if (!permalinkEntry?.permalink) continue;
      results.push({ article, permalinkEntry });
    }
    return results;
  }

  // One post for the batch, and the page left as it was found: any dialog
  // the collection opened is closed, and `dialogStuck` says when one would not
  // close (the batch then stops instead of scrolling a page it cannot scroll).
  async function extractPostGuarded(entry, collectComments) {
    const before = new Set(openDialogs());
    let full = null;
    let failure = null;
    try {
      full = await extractCandidateFully(entry, collectComments);
    } catch (error) {
      failure = error;
    }
    const stuck = (await closeNewDialogs(before)).length > 0;
    if (failure) throw failure;
    return { full, dialogStuck: stuck };
  }

  // `collectComments` is "full auto" (requested by the user,
  // 2026-09-16): batch collection normally stays posts-only (see
  // runBatchCollection() below) because exhausting a comments dialog per
  // post is slow and multiplies clicks/scrolls on Facebook's own UI across
  // potentially many posts unattended. When a study opts in, this reuses
  // the exact same extractCommentsAndReplies() already hardened against
  // real large threads for single-post collection — no separate,
  // less-tested comment-extraction path for batch mode.
  async function extractCandidateFully(entry, collectComments) {
    const expansion = await expandPost(entry.article, entry.permalinkEntry);
    const permalinkEntry = choosePermalink(entry.article) || entry.permalinkEntry;
    const rowsInfo = selectMessageBlocks(entry.article, permalinkEntry);
    if (!rowsInfo.rows.length && !rowsInfo.sharedContent?.length) return null;
    const publication = extractPublicationExact(entry.article, permalinkEntry);
    const authorInfo = gatherAuthorCandidates(entry.article, permalinkEntry, rowsInfo.rows, publication.raw, rowsInfo.sharedRoots);
    const permalink = permalinkEntry.permalink;
    const { headerBottom, contentEnd } = contentClickBounds(entry.article, permalinkEntry);
    const actionBarTop = postContentLowerBound(entry.article, headerBottom);
    const lowerBound = actionBarTop ?? contentEnd ?? entry.article.getBoundingClientRect().bottom;
    const externalId = postIdFromUrl(permalink);
    let comments = [];
    let commentsDiagnostics = null;
    if (collectComments) {
      const commentsResult = await extractCommentsAndReplies(entry.article, externalId, lowerBound);
      comments = commentsResult.items;
      commentsDiagnostics = commentsResult.diagnostics;
    }
    return {
      post: {
        external_id: externalId,
        source_url: permalink,
        published_raw: publication.raw,
        published_at: publication.iso,
        page_title: document.title || null,
        parser_version: RW_VERSION,
        raw_capture: rawCapture(entry.article, rowsInfo, expansion, permalinkEntry, authorInfo),
        media: extractMediaInBounds(entry.article, headerBottom, lowerBound)
      },
      comments,
      comments_diagnostics: commentsDiagnostics
    };
  }

  // Scrolls roughly one viewport further and waits (with jitter) both for
  // Facebook to lazy-load more of the feed and to keep the pace close to a
  // human scrolling, rather than a fast mechanical sweep.
  //
  // `nudge`, when true, does a small scroll-up-then-back-down wiggle before
  // the real scroll and waits noticeably longer. Real capture data
  // (2026-09-16, full auto): a run stopped after only 5 posts,
  // reporting "end of feed" — but the group plainly has far more history.
  // Each post's comments dialog can take from seconds to minutes to
  // exhaust (this run collected 109 comments/replies from just those 5
  // posts), so by the time control returns here the tab has often sat
  // scroll-idle for a long stretch. Facebook's own lazy-load appears to
  // need an active nudge to resume after that, not just another small
  // scrollBy — a plain repeat of the same short scroll kept finding no
  // growth and gave up prematurely. The caller asks for this nudge once
  // growth has already failed once, rather than on every step, so a
  // genuinely fast, uninterrupted posts-only run is not slowed down by it.
  async function scrollStep(nudge) {
    const before = document.body.scrollHeight;
    if (nudge) {
      window.scrollBy({ top: -400, behavior: "auto" });
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    window.scrollBy({ top: Math.round(innerHeight * 0.85), behavior: "smooth" });
    const waitMs = nudge ? 2200 + Math.floor(Math.random() * 1200) : 900 + Math.floor(Math.random() * 700);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    const after = document.body.scrollHeight;
    const reachedBottom = window.scrollY + innerHeight >= after - 4;
    return after > before + 4 || !reachedBottom;
  }

  let batchStopRequested = false;
  // Which batch this tab is running (assigned by background.js) and whether
  // its loop is alive. background.js asks both with RW_BATCH_PING, and every
  // message below carries the runId so that a run that was already closed
  // (Stop, tab reload...) can never change a newer one.
  let currentRunId = null;
  let batchActive = false;
  let singleExtractActive = 0;

  // Never let one of the extension's own clicks take the tab away from the
  // group feed (2026-12-03: in Chrome a batch ended with the tab on another
  // site, and a later run was seen navigating to
  // /groups/<id>/user/<id> — a member's profile in the group). The automatic
  // clicks ("Ver mais", "Ver respostas", the comment-count control...) are
  // found by label or structure and can land on a link: an author name, an
  // outbound link preview, a hashtag, Facebook's l.facebook.com redirect.
  // While collecting, a click the page did not receive from the user
  // (event.isTrusted === false) on a link is cancelled before Facebook's own
  // handlers see it unless the link stays on this page. That includes links
  // to the post's own page (/posts/, /permalink/): 2026-12-03, Chrome, the
  // comment-count control of a group was such a link and clicking it made a
  // full page load, which ends the content script and the batch with it.
  // The researcher's own clicks are never touched.
  const FACEBOOK_PAGE_HOSTS = new Set(["www.facebook.com", "facebook.com", "web.facebook.com", "m.facebook.com"]);
  function blockedLinkReason(link) {
    const raw = link.getAttribute("href") || "";
    if (!raw || raw.startsWith("#") || /^javascript:/i.test(raw)) return null;
    let url;
    try {
      url = new URL(raw, location.href);
    } catch (_) {
      return null;
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") return "non_http";
    if (!FACEBOOK_PAGE_HOSTS.has(url.hostname)) return "outbound";
    if (url.pathname.replace(/\/+$/, "") === location.pathname.replace(/\/+$/, "")) return null;
    if (/\/(posts|permalink)\//.test(url.pathname)) return "post_page";
    if (/\/groups\/[^/]+\/user\//.test(url.pathname) || /\/profile\.php$/.test(url.pathname)) return "profile";
    return "other_page";
  }
  // The controls the extension clicks to open comments and replies ("Ver
  // mais comentários", "Ver N respostas", "Ver mais") often sit inside a
  // link to the post. Clicking them is what loads the comments, and
  // Facebook does not follow the link. Cancelling those clicks only stopped
  // the comments from loading: 2026-12-03, every post came back partial and
  // the batch stopped after two of them ("Facebook is not loading comments
  // and replies"), with the tab never leaving the feed. So a click the
  // extension just made to expand something is let through, and a
  // navigation it causes is stopped by the navigation guard below instead.
  const EXPANSION_CLICKS = new Set(["expand_label", "load_more_comments", "expand_replies", "close_dialog"]);
  let blockedClicks = 0;
  window.addEventListener("click", (event) => {
    if (event.isTrusted) return;
    if (!batchActive && !singleExtractActive) return;
    const expanding = !!lastAutoClick && EXPANSION_CLICKS.has(lastAutoClick.where) && Date.now() - lastAutoClick.at < 200;
    const link = event.target?.closest?.('a[href], [role="link"]');
    if (!link) return;
    // Facebook also renders links as role="link" elements with no href and
    // navigates from its own click handler: those always count as leaving.
    const reason = link.hasAttribute("href") ? blockedLinkReason(link) : "script_link";
    if (!reason) return;
    // An expansion click only ever sits inside the post's own link or
    // inside one of Facebook's script-driven controls, which is how the
    // comments open. Anywhere else (a member's profile, an outbound link
    // preview) it is not an expansion control, so it is still cancelled.
    if (expanding && (reason === "post_page" || reason === "script_link")) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    blockedClicks += 1;
    console.warn(`ResearchWeave: blocked an automatic click on a link that would leave the group feed (${reason}).`, link.href, "- last automatic click:", JSON.stringify(lastAutoClick));
    if (batchActive) {
      try {
        sendBatch({ type: "RW_BATCH_DIAGNOSTIC", error: "blocked_navigation_click", diagnostics: { reason, path: new URL(link.href).pathname.slice(0, 120) } });
      } catch (_) {}
    }
  }, true);

  // If the page is left anyway during a collection, keep a note in the
  // tab's sessionStorage (it survives a reload of the same site) and print it
  // when the extension starts again on the next page. "beforeunload" cannot
  // be used: Facebook's permissions policy forbids it and Chrome reports an
  // error for the extension.
  const LEFT_PAGE_KEY = "researchweaveLeftPage";
  window.addEventListener("pagehide", () => {
    if (!batchActive && !singleExtractActive) return;
    try {
      sessionStorage.setItem(LEFT_PAGE_KEY, JSON.stringify({ from: location.href, at: Date.now(), lastAutoClick }));
    } catch (_) {}
  });
  try {
    const note = sessionStorage.getItem(LEFT_PAGE_KEY);
    if (note) {
      sessionStorage.removeItem(LEFT_PAGE_KEY);
      console.warn("ResearchWeave: the previous page was left during a collection:", note);
    }
  } catch (_) {}

  // Stop the page from changing during a collection, whatever was clicked
  // (Chrome's Navigation API; Firefox without it keeps the click guard
  // above). Facebook changes pages from its own scripts, sometimes
  // from elements that are not links at all, so link checks alone missed
  // it (2026-12-03: the tab kept going to /groups/<id>/user/<id>). Only the
  // current address, with a different #hash or ?query, is let through.
  if (globalThis.navigation?.addEventListener) {
    navigation.addEventListener("navigate", (event) => {
      if (!batchActive && !singleExtractActive) return;
      if (!event.cancelable || event.hashChange || event.downloadRequest || event.userInitiated) return;
      let destination;
      try {
        destination = new URL(event.destination.url);
      } catch (_) {
        return;
      }
      if (destination.origin !== location.origin) {
        event.preventDefault();
        console.warn("ResearchWeave: blocked a page change during the collection to", destination.href);
        return;
      }
      const destinationPath = pathOf(destination.href);
      if (destinationPath === pathOf(location.href)) return;
      // Back to the address the collection started on. This is how Facebook
      // closes a post's comments, so blocking it left the window open and
      // the collection going nowhere (2026-12-03, build 5).
      if (batchHomeUrl && destinationPath === pathOf(batchHomeUrl)) return;
      // Facebook opens a post's comments by putting the post's own address
      // in the bar without leaving the page; that one is allowed too. A
      // route change to anything else (a member's profile, another group)
      // takes the feed away from under the collection and is stopped.
      if (event.destination?.sameDocument && /\/(posts|permalink)\//.test(destinationPath || "")) return;
      event.preventDefault();
      console.warn("ResearchWeave: blocked a page change during the collection to", destination.href, "- last automatic click:", JSON.stringify(lastAutoClick));
      if (batchActive) {
        try {
          sendBatch({ type: "RW_BATCH_DIAGNOSTIC", error: "blocked_page_change", diagnostics: { path: destination.pathname.slice(0, 120), lastAutoClick } });
        } catch (_) {}
      }
    });
  }

  // A single step of the loop (reading one post with its comments, one
  // scroll) is allowed this long. A step that hangs must end the batch with
  // a clear message instead of leaving it "running" forever (2026-10-27).
  // Full-auto steps are minutes slower (see scrollStep()'s comment).
  const POST_STEP_TIMEOUT_MS = 2 * 60 * 1000;
  const POST_STEP_WITH_COMMENTS_TIMEOUT_MS = 15 * 60 * 1000;
  const SCROLL_STEP_TIMEOUT_MS = 5 * 60 * 1000;

  function sendBatch(message) {
    try {
      const sent = api.runtime.sendMessage({ ...message, runId: currentRunId });
      if (sent && typeof sent.catch === "function") sent.catch(() => {});
    } catch (_) {}
  }

  // The batch stops when Facebook fails to load comments or replies on this
  // many posts in a row (see expandCommentsAndReplies): carrying on only
  // repeats failing requests, and the researcher's own account is the one
  // making them. What was collected is already saved.
  const FACEBOOK_STALL_POST_LIMIT = 2;

  function nextFacebookStallStreak(streak, full) {
    return full?.comments_diagnostics?.expansion?.facebook_not_loading ? streak + 1 : 0;
  }

  // Waits for one step, but gives up when it takes longer than timeoutMs or
  // when Stop was pressed meanwhile (the flag used to be read only between
  // steps, so Stop could wait out a whole slow step). The abandoned step may
  // still finish in the background; its result is ignored and the batch ends.
  // An exception from the step is passed on.
  function raceStep(stepPromise, timeoutMs) {
    return new Promise((resolve, reject) => {
      let finished = false;
      let timer = null;
      let poll = null;
      const settle = (outcome) => {
        if (finished) return false;
        finished = true;
        clearTimeout(timer);
        clearInterval(poll);
        outcome();
        return true;
      };
      timer = setTimeout(() => settle(() => resolve({ timedOut: true })), timeoutMs);
      poll = setInterval(() => {
        if (batchStopRequested) settle(() => resolve({ stopped: true }));
      }, 500);
      stepPromise.then(
        (value) => settle(() => resolve({ value })),
        (error) => settle(() => reject(error))
      );
    });
  }

  // Always ends with RW_BATCH_DONE, whatever happens inside the loop: an
  // exception used to leave the batch "running" in the extension's storage
  // for good.
  async function runBatchCollection(runId, fromDateStr, toDateStr, groupUrl, group_name, collectComments, resume = null) {
    console.info(`ResearchWeave Collect ${api.runtime.getManifest().version_name || RW_VERSION}: batch ${resume ? "resumed" : "started"}.`);
    currentRunId = runId;
    batchActive = true;
    batchHomeUrl = location.href;
    const stats = {
      seen: 0,
      collected_candidates: 0,
      comment_items: 0,
      skipped_out_of_range: 0,
      skipped_unparseable_date: 0,
      skipped_no_message_text: 0,
      scroll_steps: 0
    };
    // Resumed after an automatic return to the feed (background.js): the
    // counters carry on and the posts already collected are skipped.
    const skipKeys = Array.isArray(resume?.skipKeys) ? resume.skipKeys : [];
    if (resume) {
      for (const key of Object.keys(stats)) {
        if (typeof resume.stats?.[key] === "number") stats[key] = resume.stats[key];
      }
      console.warn(`ResearchWeave: back on the group feed after the tab went to ${resume.leftTo || "another page"}. Resuming the collection (automatic return ${resume.count} of ${resume.max}); ${skipKeys.length} posts already collected are skipped.`);
    }
    let reason = "error";
    const dialogsAtStart = new Set(openDialogs());
    try {
      reason = await runBatchLoop(stats, fromDateStr, toDateStr, groupUrl, group_name, collectComments, skipKeys);
    } catch (error) {
      sendBatch({
        type: "RW_BATCH_DIAGNOSTIC",
        error: "batch_loop_exception",
        diagnostics: { message: String(error?.message || error).slice(0, 300), stats }
      });
    } finally {
      batchActive = false;
      batchHomeUrl = null;
      // Leave the researcher's page as it was found (a step that was given up
      // on, or Stop, can leave a dialog open).
      try { await closeNewDialogs(dialogsAtStart); } catch (_) {}
      if (reason === "step_timeout") {
        sendBatch({ type: "RW_BATCH_DIAGNOSTIC", error: "batch_step_timeout", diagnostics: { stats } });
      }
      if (reason === "facebook_not_loading") {
        // stats.facebook_error_sample says what the toast looked like (role,
        // tag, text), or is null when only the no-growth signal fired.
        sendBatch({ type: "RW_BATCH_DIAGNOSTIC", error: "batch_facebook_not_loading", diagnostics: { stats } });
      }
      const summary = `${stats.collected_candidates} collected, ${stats.seen} seen, ${blockedClicks} blocked clicks`;
      if (reason === "end_of_feed" || reason === "reached_from_date" || reason === "stopped") {
        console.info(`ResearchWeave: batch finished (${reason}) - ${summary}.`);
      } else {
        console.warn(`ResearchWeave: batch stopped early (${reason}) - ${summary}.`, JSON.stringify(stats));
      }
      sendBatch({ type: "RW_BATCH_DONE", reason, stats });
    }
  }

  async function runBatchLoop(stats, fromDateStr, toDateStr, groupUrl, group_name, collectComments, skipKeys = []) {
    batchStopRequested = false;
    const now = new Date();
    const fromDate = fromDateStr ? new Date(`${fromDateStr}T00:00:00`) : null;
    const toDate = toDateStr ? new Date(`${toDateStr}T23:59:59`) : null;

    const processed = new Set(skipKeys);
    let consecutiveTooOld = 0;
    let consecutiveNoNewContent = 0;
    const startedAt = Date.now();
    // Safety valves: this loop must never run away unattended.
    const MAX_RUNTIME_MS = 45 * 60 * 1000;
    const MAX_SCROLL_STEPS = 2000;
    const TOO_OLD_STREAK_LIMIT = 4;
    // Full-auto mode (collectComments) gets far more patience before concluding
    // "end of feed": each pass is minutes slower than posts-only mode (see
    // scrollStep()'s comment above), so the same 5-round limit tuned for a
    // fast, continuous posts-only scroll gave up after collecting only 5
    // posts from a group with far more history.
    const NO_NEW_CONTENT_LIMIT = collectComments ? 15 : 5;

    // workingKey: the post being extracted now; doneKey: a post finished
    // (background.js keeps both, to skip finished posts after a return).
    function reportProgress(extra, keys = {}) {
      sendBatch({ type: "RW_BATCH_PROGRESS", stats: { ...stats, ...(extra || {}) }, ...keys });
    }

    const postStepTimeoutMs = collectComments ? POST_STEP_WITH_COMMENTS_TIMEOUT_MS : POST_STEP_TIMEOUT_MS;
    let facebookStallStreak = 0;

    // Posts whose date could not be read are counted, but the counter does not
    // say WHY. The first few are described in data/diagnostics.log.
    const UNRECOGNISED_SAMPLE_LIMIT = 10;
    const unrecognised = [];
    let unrecognisedSent = false;
    const clip = (value) => (value == null ? null : String(value).slice(0, 120));
    function flushUnrecognised() {
      if (unrecognisedSent || !unrecognised.length) return;
      unrecognisedSent = true;
      sendBatch({
        type: "RW_BATCH_DIAGNOSTIC",
        error: "batch_unrecognised_dates",
        diagnostics: { total_so_far: stats.skipped_unparseable_date, samples: unrecognised }
      });
    }

    let reason = "unknown";
    outer:
    while (true) {
      if (batchStopRequested) { reason = "stopped"; break; }
      if (Date.now() - startedAt > MAX_RUNTIME_MS) { reason = "max_runtime_reached"; break; }
      if (stats.scroll_steps > MAX_SCROLL_STEPS) { reason = "max_scroll_steps_reached"; break; }

      const entries = findAllArticlesInDocumentOrder();
      let sawNewInThisPass = false;

      for (const entry of entries) {
        if (batchStopRequested) { reason = "stopped"; break outer; }
        const key = entry.permalinkEntry.permalink;
        if (!key || processed.has(key)) continue;
        processed.add(key);
        sawNewInThisPass = true;
        stats.seen += 1;

        // Cheap check first: read the date without expanding/clicking
        // anything, so an out-of-range post costs almost nothing.
        const cheapPublication = extractPublication(entry.article, entry.permalinkEntry);
        const parsedDate = cheapPublication.iso
          ? new Date(cheapPublication.iso)
          : parseRelativeOrAbsoluteDate(cheapPublication.raw, now);

        if (!parsedDate || Number.isNaN(parsedDate.getTime())) {
          stats.skipped_unparseable_date += 1;
          if (unrecognised.length < UNRECOGNISED_SAMPLE_LIMIT) {
            unrecognised.push({
              raw: clip(cheapPublication.raw),
              aria_label: clip(entry.permalinkEntry.link?.getAttribute?.("aria-label")),
              permalink: entry.permalinkEntry.permalink
            });
            if (unrecognised.length === UNRECOGNISED_SAMPLE_LIMIT) flushUnrecognised();
          }
          consecutiveTooOld = 0;
          reportProgress();
          continue;
        }

        if (toDate && parsedDate.getTime() > toDate.getTime()) {
          // Too new — still scrolling towards the requested range.
          consecutiveTooOld = 0;
          reportProgress({ newest_seen: parsedDate.toISOString() });
          continue;
        }
        if (fromDate && parsedDate.getTime() < fromDate.getTime()) {
          stats.skipped_out_of_range += 1;
          consecutiveTooOld += 1;
          reportProgress({ oldest_seen: parsedDate.toISOString() });
          if (consecutiveTooOld >= TOO_OLD_STREAK_LIMIT) { reason = "reached_from_date"; break outer; }
          continue;
        }

        consecutiveTooOld = 0;
        // Diagnostics only (2026-09-16): full-auto mode stalls with "end of feed"
        // after only a handful of posts, while posts-only batch collection
        // on the exact same group/date-range just worked correctly (34
        // posts, reached the requested start date cleanly) — so whatever
        // is wrong is specific to opening/exhausting a comments dialog per
        // post, not the core scroll loop. Capture scroll position and
        // rendered-article counts around the comments extraction itself so
        // a stall can be diagnosed from data/diagnostics.log instead of
        // guessing again blind.
        const scrollYBefore = window.scrollY;
        const heightBefore = document.body.scrollHeight;
        const articlesBefore = collectComments ? findAllArticlesInDocumentOrder().length : null;
        reportProgress(null, { workingKey: key });
        const step = await raceStep(extractPostGuarded(entry, collectComments), postStepTimeoutMs);
        if (step.stopped) { reason = "stopped"; break outer; }
        if (step.timedOut) { reason = "step_timeout"; break outer; }
        const { full, dialogStuck } = step.value;
        if (collectComments) {
          const scrollYAfter = window.scrollY;
          const heightAfter = document.body.scrollHeight;
          const articlesAfter = findAllArticlesInDocumentOrder().length;
          if (Math.abs(scrollYAfter - scrollYBefore) > 200 || heightAfter < heightBefore - 200 || articlesAfter < articlesBefore) {
            sendBatch({
              type: "RW_BATCH_DIAGNOSTIC",
              diagnostics: {
                after_post_external_id: full?.post?.external_id || null,
                scroll_y_before: scrollYBefore,
                scroll_y_after: scrollYAfter,
                height_before: heightBefore,
                height_after: heightAfter,
                articles_before: articlesBefore,
                articles_after: articlesAfter
              }
            });
          }
        }
        if (!full) {
          stats.skipped_no_message_text += 1;
          reportProgress({ oldest_seen: parsedDate.toISOString() }, { doneKey: key });
          if (dialogStuck) { reason = "dialog_stuck"; break outer; }
          continue;
        }
        stats.collected_candidates += 1;
        if (full.comments?.length) stats.comment_items += full.comments.length;
        reportProgress({ oldest_seen: parsedDate.toISOString() }, { doneKey: key });
        sendBatch({
          type: "RW_BATCH_POST",
          group_url: groupUrl,
          group_name,
          post: full.post,
          comments: full.comments,
          comments_diagnostics: full.comments_diagnostics
        });
        // This post is saved above; only then decide whether to go on.
        if (dialogStuck) { reason = "dialog_stuck"; break outer; }
        if (full.comments_diagnostics?.expansion?.facebook_not_loading) {
          console.warn("ResearchWeave: Facebook did not load the comments/replies of this post. Expansion:", JSON.stringify(full.comments_diagnostics.expansion), "- blocked clicks so far:", blockedClicks);
        }
        facebookStallStreak = nextFacebookStallStreak(facebookStallStreak, full);
        if (facebookStallStreak >= FACEBOOK_STALL_POST_LIMIT) {
          stats.facebook_error_sample = full.comments_diagnostics.expansion.facebook_error_sample || null;
          reason = "facebook_not_loading";
          break outer;
        }

        // Pace between posts too, not just between scrolls — avoid a burst
        // of clicks/requests even when many posts are visible at once.
        await new Promise((resolve) => setTimeout(resolve, 400 + Math.floor(Math.random() * 400)));
      }

      if (reason !== "unknown" || batchStopRequested) {
        if (reason === "unknown") reason = "stopped";
        break;
      }

      stats.scroll_steps += 1;
      const scroll = await raceStep(scrollStep(consecutiveNoNewContent > 0), SCROLL_STEP_TIMEOUT_MS);
      if (scroll.stopped) { reason = "stopped"; break; }
      if (scroll.timedOut) { reason = "step_timeout"; break; }
      const grew = scroll.value;
      if (!sawNewInThisPass && !grew) {
        consecutiveNoNewContent += 1;
        if (consecutiveNoNewContent >= NO_NEW_CONTENT_LIMIT) { reason = "end_of_feed"; break; }
      } else {
        consecutiveNoNewContent = 0;
      }
    }

    flushUnrecognised();
    return reason;
  }

  const api = globalThis.browser ?? globalThis.chrome;
  api.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type === "RW_PAGE_INFO") {
      sendResponse({
        ok: true,
        is_facebook_group: !!canonicalGroupUrl(),
        group_url: canonicalGroupUrl(),
        group_name: canonicalGroupUrl() ? groupName() : null
      });
      return false;
    }
    if (message?.type === "RW_EXTRACT_VISIBLE_POST") {
      singleExtractActive += 1;
      if (!batchHomeUrl) batchHomeUrl = location.href;
      extractOneVisiblePost()
        .finally(() => {
          singleExtractActive = Math.max(0, singleExtractActive - 1);
          if (!batchActive && !singleExtractActive) batchHomeUrl = null;
        })
        .then(sendResponse)
        .catch((error) => sendResponse({ ok: false, error: "extract_failed", message: error?.message || String(error) }));
      return true;
    }
    if (message?.type === "RW_BATCH_RUN") {
      if (batchActive) {
        // This tab is already running a batch; never start a second loop.
        sendResponse({ ok: false, error: "busy" });
        return false;
      }
      const groupUrl = canonicalGroupUrl();
      if (!groupUrl) {
        currentRunId = message.runId || null;
        sendBatch({ type: "RW_BATCH_DONE", reason: "not_facebook_group", stats: {} });
        sendResponse({ ok: false, error: "not_facebook_group" });
        return false;
      }
      // Answer first and start the loop afterwards: its first pass over the
      // posts already on the page is synchronous DOM work, and the background
      // closes a start that is not answered in time (a loop that kept running
      // with no "Stop" in the panel, 2026-11-21).
      const runId = message.runId || null;
      const { fromDate, toDate } = message;
      const collectComments = !!message.collectComments;
      const name = groupName();
      const resume = message.resume || null;
      currentRunId = runId;
      batchActive = true;
      // startUrl: the address background.js brings the tab back to if it
      // leaves the feed during the run.
      sendResponse({ ok: true, startUrl: location.href });
      setTimeout(() => runBatchCollection(runId, fromDate, toDate, groupUrl, name, collectComments, resume), 0);
      return false;
    }
    if (message?.type === "RW_BATCH_STOP") {
      batchStopRequested = true;
      sendResponse({ ok: true });
      return false;
    }
    if (message?.type === "RW_BATCH_PING") {
      sendResponse({ ok: true, runId: currentRunId, active: batchActive });
      return false;
    }
    return false;
  });

  // Say which page this tab now shows. If a batch was running in this tab,
  // the page that ran it is gone: background.js takes the tab back to the
  // feed the run started on, or resumes the run if this is that feed.
  sendBatch({ type: "RW_BATCH_HELLO", url: location.href });
})();
