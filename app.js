/* ============================================================
   FlashQuiz
   글을 붙여넣으면 빈칸·4지선다·플래시카드 퀴즈를 만들어 주는
   100% 브라우저 학습 웹앱. 서버도, 유료 API도, 로그인도 없다.
   ============================================================ */
(function () {
  'use strict';

  /* ───────────────────────── 0. 도구 ───────────────────────── */
  const appEl = document.getElementById('app');
  const $ = (sel, root) => (root || document).querySelector(sel);

  const esc = (s) =>
    String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const norm = (s) =>
    String(s)
      .toLowerCase()
      .replace(/[\s\u00a0.,!?~·…"'“”‘’()\[\]{}<>/\\|:;]/g, '');

  function shuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const t = a[i];
      a[i] = a[j];
      a[j] = t;
    }
    return a;
  }

  function uniq(arr) {
    const seen = new Set();
    const out = [];
    for (const v of arr) {
      const n = norm(v);
      if (!n || seen.has(n)) continue;
      seen.add(n);
      out.push(v);
    }
    return out;
  }

  let toastTimer = null;
  function toast(msg) {
    const el = document.getElementById('toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
  }

  function todayLabel(ts) {
    try {
      return new Date(ts).toLocaleDateString('ko-KR', { month: 'numeric', day: 'numeric' });
    } catch (e) {
      return '';
    }
  }

  /* ─────────────────── 0-1. 사진 → 글자 (OCR) ───────────────────
     Tesseract.js(CDN, v5)를 브라우저에서만 돌린다.
     사진은 어디로도 보내지 않고, 기기 안에서 글자만 뽑는다.
     ──────────────────────────────────────────────────────────── */
  const TESS_CDN = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
  let tessLoading = null;

  function loadTesseract() {
    if (window.Tesseract) return Promise.resolve(window.Tesseract);
    if (tessLoading) return tessLoading;
    tessLoading = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = TESS_CDN;
      s.async = true;
      s.onload = () => (window.Tesseract ? resolve(window.Tesseract) : reject(new Error('Tesseract 없음')));
      s.onerror = () => {
        tessLoading = null;
        reject(new Error('불러오기 실패'));
      };
      document.head.appendChild(s);
    });
    return tessLoading;
  }

  // 사진을 캔버스에 다시 그려 (1) EXIF 회전 정리 (2) 너무 큰 사진 축소 (3) HEIC 등도 JPEG로 통일
  function prepareImage(file, maxSide) {
    const limit = maxSide || 2000;
    return new Promise((resolve) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      const done = (out) => {
        URL.revokeObjectURL(url);
        resolve(out);
      };
      img.onload = () => {
        try {
          const w = img.naturalWidth || img.width;
          const h = img.naturalHeight || img.height;
          if (!w || !h) return done(file);
          const scale = Math.min(1, limit / Math.max(w, h));
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(w * scale));
          canvas.height = Math.max(1, Math.round(h * scale));
          const ctx = canvas.getContext('2d');
          if (!ctx) return done(file);
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          canvas.toBlob((b) => done(b || file), 'image/jpeg', 0.92);
        } catch (e) {
          done(file);
        }
      };
      img.onerror = () => done(file);
      img.src = url;
    });
  }

  // 긴 줄을 문장 단위로 끊기
  function splitLongLine(line) {
    if (line.length <= 100) return [line];
    const out = [];
    let buf = '';
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      buf += ch;
      const end = ch === '。' || ch === '？' || ch === '！' || ch === '?' || ch === '!' ||
        (ch === '.' && (i + 1 >= line.length || line[i + 1] === ' '));
      if (end) {
        const t = buf.trim();
        if (t.length >= 20) {
          out.push(t);
          buf = '';
        }
      }
    }
    const rest = buf.trim();
    if (rest) {
      if (rest.length < 20 && out.length) out[out.length - 1] += ' ' + rest;
      else out.push(rest);
    }
    return out.length ? out : [line];
  }

  // OCR 원문에서 노이즈 줄바꿈·기호를 정리
  function cleanOcrText(raw) {
    const src = String(raw || '\n')
      .replace(/\r\n?/g, '\n')
      .replace(/\u00a0|\u3000/g, ' ')
      .replace(/[：]/g, ':')
      .replace(/[“”]/g, '"')
      .replace(/[‘’]/g, "'");

    const lines = [];
    for (const rawLine of src.split('\n')) {
      let l = rawLine.replace(/[ \t]+/g, ' ').trim();
      if (!l) continue;
      if (!/[가-힣A-Za-z0-9]/.test(l)) continue; // 기호만 있는 줄은 버린다
      const letters = l.replace(/[^가-힣ㄱ-ㅎㅏ-ㅣA-Za-z0-9]/g, '');
      if (letters.length < 1) continue;
      // 글자보다 기호가 훨씬 많은 줄(예: "므 =| = [=] [=]")은 OCR 잡음으로 본다
      const solid = l.replace(/\s/g, '').length;
      if (solid >= 6 && letters.length / solid < 0.4) continue;
      // 시험지 상단·하단의 인적사항 틀 (빈 괄호가 두 개 이상) 같은 줄은 버린다
      const blanks = (l.match(/\(\s*[_＿]?\s*\)/g) || []).length;
      if (blanks >= 2 && letters.length < 24) continue;
      lines.push(l);
    }

    const endsSentence = (l) => /[.!?:。？！]$/.test(l) || /[\)\]】」』"'”]$/.test(l);
    const startsItem = (l) =>
      /^([①-⑳]|\d{1,2}[).]|[•·▪◦‣▶■□※]|[ㄱ-ㅎ][.)]\s|[가-힣A-Za-z]{1,6}\s*:)/.test(l) || /^[<\[【]/.test(l);

    // 잘린 줄 이어 붙이기 (하이픈으로 끊긴 경우 + 문장이 이어지는 경우)
    const merged = [];
    for (const l of lines) {
      const prev = merged[merged.length - 1];
      if (prev && /[-‐–]$/.test(prev) && !/[.!?:]$/.test(prev)) {
        merged[merged.length - 1] = prev.replace(/[-‐–]$/, '') + l;
        continue;
      }
      const joinable =
        prev &&
        !endsSentence(prev) &&
        !startsItem(l) &&
        !startsItem(prev) &&
        prev.length >= 12 &&
        /[가-힣]$/.test(prev);
      if (joinable) merged[merged.length - 1] = prev + ' ' + l;
      else merged.push(l);
    }

    const out = [];
    for (const p of merged) {
      for (const s of splitLongLine(p)) {
        const t = s.replace(/\s+/g, ' ').trim();
        if (t) out.push(t);
      }
    }
    return out.join('\n');
  }

  /* ───────────────────────── 1. 저장소 ───────────────────────── */
  const K_SETS = 'flashquiz.sets.v1';
  const K_WRONG = 'flashquiz.wrong.v1';

  function readJSON(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return fallback;
      const v = JSON.parse(raw);
      return v == null ? fallback : v;
    } catch (e) {
      return fallback;
    }
  }
  function writeJSON(key, val) {
    try {
      localStorage.setItem(key, JSON.stringify(val));
      return true;
    } catch (e) {
      toast('저장 공간이 부족해 저장하지 못했어요');
      return false;
    }
  }

  const getSets = () => {
    const v = readJSON(K_SETS, []);
    return Array.isArray(v) ? v : [];
  };
  const getWrongAll = () => {
    const v = readJSON(K_WRONG, {});
    return v && typeof v === 'object' ? v : {};
  };
  const getWrong = (key) => {
    const all = getWrongAll();
    return Array.isArray(all[key]) ? all[key] : [];
  };

  function saveSet(set) {
    const sets = getSets();
    const entry = {
      id: set.key,
      title: set.title,
      text: set.text,
      count: set.items.length,
      savedAt: Date.now(),
    };
    const i = sets.findIndex((x) => x.id === entry.id);
    if (i >= 0) sets[i] = entry;
    else sets.unshift(entry);
    writeJSON(K_SETS, sets.slice(0, 60));
  }
  const isSaved = (key) => getSets().some((s) => s.id === key);

  function deleteSet(id) {
    writeJSON(K_SETS, getSets().filter((s) => s.id !== id));
    const all = getWrongAll();
    if (all[id]) {
      delete all[id];
      writeJSON(K_WRONG, all);
    }
  }

  function addWrong(key, q) {
    const all = getWrongAll();
    const list = Array.isArray(all[key]) ? all[key] : [];
    const rec = {
      qid: q.qid,
      kind: q.kind,
      prompt: q.prompt,
      sub: q.sub,
      answer: q.answer,
      options: q.options || null,
      missedAt: Date.now(),
    };
    const i = list.findIndex((x) => x.qid === rec.qid);
    if (i >= 0) list[i] = rec;
    else list.push(rec);
    all[key] = list;
    writeJSON(K_WRONG, all);
  }

  function removeWrong(key, qid) {
    const all = getWrongAll();
    const list = (Array.isArray(all[key]) ? all[key] : []).filter((x) => x.qid !== qid);
    if (list.length) all[key] = list;
    else delete all[key];
    writeJSON(K_WRONG, all);
  }

  function clearWrong(key) {
    const all = getWrongAll();
    delete all[key];
    writeJSON(K_WRONG, all);
  }

  /* ───────────────────────── 2. 텍스트 → 문제 ───────────────────────── */
  const STOPWORDS = new Set([
    '그리고', '그러나', '하지만', '따라서', '또한', '즉', '이런', '그런', '저런', '매우', '아주', '정말',
    '가장', '다른', '같은', '위해', '위한', '대한', '대해', '경우', '때문', '다음', '여러', '것은', '것을',
    '것이', '것을', '하는', '되는', '있는', '없는', '한다', '된다', '있다', '없다', '하다', '그것', '이것',
    '저것', '무엇', '어떤', '모든', '각각', '서로', '다시', '아직', '이미', '또는', '및', '등등',
  ]);

  const PARTICLES = [
    '으로서', '으로써', '에서는', '에게서', '이라고', '라는', '이라는', '에서', '에게', '으로', '라고',
    '부터', '까지', '보다', '처럼', '만큼', '이나', '라서', '하고', '은', '는', '이', '가', '을', '를',
    '의', '에', '와', '과', '도', '로', '만', '랑', '께', '야', '여',
  ];

  function stripParticle(word) {
    for (const p of PARTICLES) {
      if (word.length > p.length + 1 && word.endsWith(p)) return word.slice(0, word.length - p.length);
    }
    return word;
  }

  function pickKeyword(sentenceRaw) {
    const sentence = String(sentenceRaw).replace(/[.!?。！？]+$/, '').trim();
    if (!sentence) return '';

    // 1) "…을/를 X라고 한다" 형태 → X가 개념
    let m = sentence.match(/([가-힣A-Za-z][가-힣A-Za-z0-9]{1,})\s*(?:이)?라고\s*(?:한다|합니다|부른다|말한다|한다\.)$/);
    if (m) return m[1];

    // 2) 문장 첫머리의 주제 "X은/는 …"
    m = sentence.match(/^([가-힣A-Za-z][가-힣A-Za-z0-9]{1,})\s*(?:은|는|이란|란)\s/);
    if (m && !STOPWORDS.has(m[1])) return m[1];

    // 3) 가장 긴 내용어
    const tokens = sentence
      .split(/[\s,·、:;()"'“”‘’\[\]]+/)
      .map((t) => t.replace(/[.!?。！？]+$/, ''))
      .map(stripParticle)
      .filter((t) => t && t.length >= 2 && /[가-힣A-Za-z]/.test(t))
      .filter((t) => !STOPWORDS.has(t));

    if (!tokens.length) {
      const fallback = sentence.split(/\s+/).sort((a, b) => b.length - a.length)[0] || sentence;
      return fallback.replace(/[.!?。！？]+$/, '');
    }
    let best = tokens[0];
    for (const t of tokens) {
      if (t.length > best.length) best = t;
    }
    return best;
  }

  function cleanupText(s) {
    return String(s).replace(/\s+/g, ' ').trim();
  }

  function stripMarker(line) {
    return line
      .replace(/^[•·▪◦‣∙]\s*/, '')
      .replace(/^[-*+]\s+/, '')
      .replace(/^\(?\d{1,3}[).]\s*/, '')
      .replace(/^[①-⑳]\s*/, '')
      .replace(/^[a-zA-Z][).]\s+/, '');
  }

  function parseText(raw) {
    const items = [];
    let heading = '';
    const lines = String(raw || '')
      .replace(/\r\n?/g, '\n')
      .split('\n');

    for (const rawLine of lines) {
      let line = rawLine.trim();
      if (!line) continue;

      const hm = line.match(/^#{1,6}\s+(.+)$/);
      if (hm) {
        if (!heading) heading = cleanupText(hm[1]);
        continue;
      }
      if (/^[-=_*~]{3,}$/.test(line)) continue;
      if (/^\[[^\]]{1,30}\]$/.test(line)) continue;

      line = stripMarker(line);
      if (!line || line.length < 2) continue;

      // 1) 콜론 (개념: 설명)
      const cm = line.match(/^([^:：]{1,80}?)\s*[:：]\s*(.+)$/);
      if (cm) {
        const front = cleanupText(cm[1]);
        const back = cleanupText(cm[2]);
        // 뒤쪽이 기호뿐이면(예: "( )") 개념:설명으로 보지 않는다
        if (front && back && front.length <= 60 && /[가-힣A-Za-z0-9]/.test(back)) {
          items.push({ type: 'pair', front: front, back: back });
          continue;
        }
      }

      // 2) 대시 (용어 - 설명)
      const dm = line.match(/^(.{1,40}?)\s+[–—]\s+(.{3,})$/);
      if (dm) {
        const front = cleanupText(dm[1]);
        const back = cleanupText(dm[2]);
        if (front && back) {
          items.push({ type: 'pair', front: front, back: back });
          continue;
        }
      }

      // 3) 줄글 → 문장
      const text = cleanupText(line);
      items.push({ type: 'sentence', text: text, keyword: pickKeyword(text) });
    }

    // 중복 제거
    const seen = new Set();
    const out = [];
    for (const it of items) {
      const sig = it.type === 'pair' ? 'p|' + norm(it.front) + '|' + norm(it.back) : 's|' + norm(it.text);
      if (seen.has(sig)) continue;
      seen.add(sig);
      out.push(it);
    }
    return { items: out.slice(0, 200), heading: heading };
  }

  function makeBlank(text, keyword) {
    const i = text.indexOf(keyword);
    if (i < 0) return text;
    return text.slice(0, i) + '____' + text.slice(i + keyword.length);
  }

  /* ───────────────────────── 3. 문제 생성 ───────────────────────── */
  const KOR_POOL = '가나다라마바사아자차카타파하거너더러머버서어저처커터퍼허고노도로모보소오조초코토포호구누두루무부수우주추쿠투푸후기니디리미비시이지치키티피히'.split('');
  const ENG_POOL = 'abcdefghijklmnopqrstuvwxyz'.split('');

  function mutate(word) {
    const chars = Array.from(String(word));
    if (!chars.length) return null;
    const idx = Math.floor(Math.random() * chars.length);
    const c = chars[idx];
    let repl = null;
    if (/[가-힣]/.test(c)) {
      repl = KOR_POOL[Math.floor(Math.random() * KOR_POOL.length)];
    } else if (/[a-zA-Z]/.test(c)) {
      let n = c;
      let guard = 0;
      while (n.toLowerCase() === c.toLowerCase() && guard++ < 20) {
        n = ENG_POOL[Math.floor(Math.random() * ENG_POOL.length)];
      }
      repl = c === c.toUpperCase() ? n.toUpperCase() : n;
    } else if (/[0-9]/.test(c)) {
      repl = String(Math.floor(Math.random() * 10));
    }
    if (!repl || repl === c) return null;
    chars[idx] = repl;
    return chars.join('');
  }

  function makeOptions(answer, pool) {
    const seen = new Set([norm(answer)]);
    const picked = [];
    for (const w of shuffle(pool)) {
      const n = norm(w);
      if (!n || seen.has(n)) continue;
      seen.add(n);
      picked.push(w);
      if (picked.length === 3) break;
    }
    let guard = 0;
    while (picked.length < 3 && guard++ < 300) {
      const v = mutate(answer);
      if (!v) continue;
      const n = norm(v);
      if (!n || seen.has(n)) continue;
      seen.add(n);
      picked.push(v);
    }
    while (picked.length < 3) picked.push('\u2014');
    return shuffle([answer, ...picked]);
  }

  function fillQuestions(items) {
    return items.map((it) => {
      if (it.type === 'pair') {
        return {
          kind: 'fill',
          qid: 'F|' + norm(it.front) + '|' + norm(it.back),
          prompt: '다음 설명에 해당하는 개념을 쓰세요',
          sub: it.back,
          sentence: false,
          answer: it.front,
        };
      }
      return {
        kind: 'fill',
        qid: 'F|' + norm(it.text),
        prompt: '빈칸에 들어갈 말을 쓰세요',
        sub: makeBlank(it.text, it.keyword),
        sentence: true,
        answer: it.keyword,
      };
    });
  }

  function mcqQuestions(items) {
    const pool = uniq(items.map((it) => (it.type === 'pair' ? it.front : it.keyword)));
    return items.map((it) => {
      const isPair = it.type === 'pair';
      const answer = isPair ? it.front : it.keyword;
      const sub = isPair ? it.back : makeBlank(it.text, it.keyword);
      return {
        kind: 'mcq',
        qid: 'M|' + norm(answer) + '|' + norm(sub),
        prompt: isPair ? '다음 설명에 해당하는 개념은?' : '빈칸에 들어갈 말로 알맞은 것은?',
        sub: sub,
        sentence: !isPair,
        answer: answer,
        options: makeOptions(answer, pool),
      };
    });
  }

  function cardList(items) {
    return items.map((it) =>
      it.type === 'pair'
        ? { front: it.front, back: it.back, tag: '개념 → 설명', qid: 'C|' + norm(it.front) }
        : { front: makeBlank(it.text, it.keyword), back: it.text, tag: '빈칸 → 정답', qid: 'C|' + norm(it.text) }
    );
  }

  function isCorrect(user, answer) {
    const u = norm(user);
    const a = norm(answer);
    if (!u || !a) return false;
    if (u === a) return true;
    const shorter = u.length <= a.length ? u : a;
    const longer = u.length <= a.length ? a : u;
    return shorter.length >= 3 && shorter.length >= longer.length * 0.6 && longer.includes(shorter);
  }

  function hintFor(answer) {
    const chars = Array.from(String(answer));
    const filled = chars.filter((c) => c !== ' ').length;
    const shown = chars
      .map((c, i) => (i === 0 || c === ' ' ? c : '○'))
      .join('');
    return shown + ' (' + filled + '글자)';
  }

  /* ───────────────────────── 4. 세트 만들기 ───────────────────────── */
  function hashKey(str) {
    let h = 5381;
    for (let i = 0; i < str.length; i++) h = ((h << 5) + h) ^ str.charCodeAt(i);
    return (h >>> 0).toString(36);
  }

  function buildSet(text, title) {
    const parsed = parseText(text);
    let t = (title || '').trim();
    if (!t) {
      if (parsed.heading) t = parsed.heading;
      else if (parsed.items.length && parsed.items[0].type === 'pair' && parsed.items[0].front.length <= 22)
        t = parsed.items[0].front + ' 외 ' + (parsed.items.length - 1) + '개';
      else if (parsed.items.length) {
        // 사진으로 읽은 글은 제목이 없으니 첫 줄을 제목으로
        const first = parsed.items[0].type === 'pair' ? parsed.items[0].front : parsed.items[0].text;
        t = first.length > 32 ? first.slice(0, 31).trim() + '…' : first;
      } else t = '나의 퀴즈';
    }
    return {
      title: t,
      text: String(text),
      items: parsed.items,
      key: 's' + hashKey(t + '\n' + String(text)),
    };
  }

  /* ───────────────────────── 5. 공유 링크 ───────────────────────── */
  function b64urlEncode(bytes) {
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function b64urlDecode(str) {
    const pad = str.length % 4 ? '='.repeat(4 - (str.length % 4)) : '';
    const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function packSet(obj) {
    const bytes = new TextEncoder().encode(JSON.stringify(obj));
    if (typeof CompressionStream === 'function') {
      try {
        const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
        const buf = await new Response(stream).arrayBuffer();
        return 'z' + b64urlEncode(new Uint8Array(buf));
      } catch (e) {
        /* 압축이 안 되면 그냥 base64 */
      }
    }
    return 'p' + b64urlEncode(bytes);
  }

  async function unpackSet(code) {
    if (!code || code.length < 2) throw new Error('empty');
    const kind = code.charAt(0);
    const body = code.slice(1);
    const bytes = b64urlDecode(body);
    if (kind === 'z') {
      const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      const buf = await new Response(stream).arrayBuffer();
      return JSON.parse(new TextDecoder().decode(buf));
    }
    return JSON.parse(new TextDecoder().decode(bytes));
  }

  function shareUrlFor(code) {
    return location.origin + location.pathname + '#q=' + code;
  }

  /* ───────────────────────── 6. 화면 상태 ───────────────────────── */
  const S = {
    view: 'home',
    set: null,
    quiz: null,
    cards: null,
    draft: { title: '', text: '' },
  };

  function show(view) {
    S.view = view;
  }

  /* ───────────────────────── 7. 홈 ───────────────────────── */
  const SAMPLE_KOR = `# 국어 문법 · 문장의 짜임
주어: 문장에서 서술의 주체가 되는 말
서술어: 주어의 동작이나 상태를 설명하는 말
목적어: 서술어가 나타내는 동작의 대상이 되는 말
보어: 서술어만으로 뜻이 완성되지 않을 때 필요한 말
관형어: 뒤에 오는 체언을 꾸며 주는 말
부사어: 서술어나 다른 말의 뜻을 더 자세히 해 주는 말
독립어: 다른 문장 성분과 직접적인 관계가 없는 말
주성분: 문장을 이루는 데 꼭 필요한 주어·서술어·목적어·보어
부속성분: 주성분의 뜻을 더 자세히 해 주는 관형어와 부사어
독립성분: 문장의 다른 성분과 관계없이 쓰이는 독립어
홑문장: 문장 성분을 한 번만 갖춘 문장
겹문장: 두 개 이상의 홑문장이 이어진 문장
안은문장: 한 문장이 다른 문장 속에 안겨 있는 문장
서술어의 뜻을 더 자세히 해 주는 문장 성분을 부사어라고 한다.
주어와 서술어만으로 이루어진 문장을 홑문장이라고 한다.`;

  const SAMPLE_ENG = `# 영단어 · 수능 빈출
serendipity: 뜻밖의 행운, 우연한 발견
ubiquitous: 어디에나 있는, 널리 퍼진
meticulous: 아주 꼼꼼한, 세심한
ambiguous: 애매한, 여러 해석이 가능한
benevolent: 자애로운, 친절한
resilient: 회복력이 있는, 잘 버티는
concise: 간결한, 짧고 명확한
inevitable: 피할 수 없는, 반드시 일어나는
pragmatic: 실용적인, 현실적인
diligent: 근면한, 부지런한`;

  function renderHome() {
    show('home');
    const sets = getSets();
    const wrongAll = getWrongAll();
    const wrongTotal = Object.keys(wrongAll).reduce((n, k) => n + (Array.isArray(wrongAll[k]) ? wrongAll[k].length : 0), 0);

    const savedHtml = sets.length
      ? `
      <section class="card">
        <h2 class="card-title">저장한 퀴즈 <span class="badge">${sets.length}</span>${
          wrongTotal ? ` <span class="badge" style="background:var(--warn-soft);color:var(--warn)">오답 ${wrongTotal}</span>` : ''
        }</h2>
        <ul class="saved-list">
          ${sets
            .map((s) => {
              const w = Array.isArray(wrongAll[s.id]) ? wrongAll[s.id].length : 0;
              return `
            <li class="saved-item" data-id="${esc(s.id)}">
              <button class="saved-open" type="button" data-open="${esc(s.id)}">
                <span class="saved-title">${esc(s.title)}</span>
                <span class="saved-meta">${s.count || 0}문제 · ${todayLabel(s.savedAt)} 저장${w ? ` · 오답 ${w}` : ''}</span>
              </button>
              <button class="icon-btn" type="button" data-del="${esc(s.id)}" aria-label="저장한 퀴즈 삭제">🗑</button>
            </li>`;
            })
            .join('')}
        </ul>
      </section>`
      : '';

    appEl.innerHTML = `
      <section class="hero">
        <h1>글만 있으면<br /><em>퀴즈</em>가 됩니다</h1>
        <p>필기·요약본을 붙여넣으면 빈칸 채우기, 4지선다, 플래시카드가 바로 만들어져요. 설치도 로그인도 결제도 없어요.</p>
      </section>

      <section class="card">
        <label class="field">
          <span class="field-label">제목 <small>(선택)</small></span>
          <input id="titleInput" class="input" type="text" maxlength="60" placeholder="예: 국어 문법 · 문장의 짜임" value="${esc(S.draft.title)}" />
        </label>
        <div class="ocr" id="ocrBox">
          <div class="ocr-head">
            <span class="ocr-title">📷 사진으로 넣기</span>
            <span class="ocr-tag">무료 · 기기 안에서만</span>
          </div>
          <button class="ocr-drop" id="photoBtn" type="button">
            <span class="ocr-drop-ico" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.5A2.5 2.5 0 0 1 5.5 6H8l1.4-1.8A1.5 1.5 0 0 1 10.6 3.6h2.8a1.5 1.5 0 0 1 1.2.6L16 6h2.5A2.5 2.5 0 0 1 21 8.5v8A2.5 2.5 0 0 1 18.5 19h-13A2.5 2.5 0 0 1 3 16.5z"/><circle cx="12" cy="12.4" r="3.4"/></svg>
            </span>
            <span class="ocr-drop-body">
              <span class="ocr-drop-main">사진 올리기</span>
              <span class="ocr-drop-sub">시험지·필기 사진에서 글자를 읽어 아래 칸에 채워요 · 여러 장 가능</span>
            </span>
          </button>
          <input type="file" id="photoInput" accept="image/*" multiple hidden />
          <div class="ocr-thumbs" id="ocrThumbs" hidden></div>
          <div class="ocr-status" id="ocrStatus" hidden>
            <div class="ocr-status-row">
              <span class="ocr-status-text" id="ocrStatusText">글자 읽는 중...</span>
              <button class="ocr-cancel" id="ocrCancel" type="button">중지</button>
            </div>
            <div class="ocr-bar"><div class="ocr-bar-fill" id="ocrBar"></div></div>
          </div>
          <p class="ocr-note">사진은 서버로 보내지 않고 이 기기 안에서만 읽어요. 손글씨나 흐린 사진은 글자가 조금 틀릴 수 있어요.</p>
        </div>

        <label class="field">
          <span class="field-label">노트 붙여넣기</span>
          <textarea id="textInput" class="textarea" spellcheck="false" placeholder="주어: 문장에서 서술의 주체가 되는 말&#10;서술어: 주어의 동작이나 상태를 설명하는 말&#10;&#10;이런 식으로 '개념: 설명'을 줄마다 써 주세요. 줄글을 그냥 붙여넣어도 핵심어를 찾아 빈칸을 만들어요.">${esc(S.draft.text)}</textarea>
        </label>
        <div class="row between wrap gap-sm" style="margin-bottom:14px">
          <div class="chars"><span id="charCount">0</span>자 · 문제 <span id="itemCount">0</span>개</div>
          <div class="row gap-sm wrap">
            <button class="chip-btn" id="sampleKor" type="button">샘플 · 국어 문법</button>
            <button class="chip-btn" id="sampleEng" type="button">샘플 · 영단어</button>
          </div>
        </div>
        <button class="btn primary block" id="makeBtn" type="button">퀴즈 만들기</button>
        <p class="hint-line">콜론(<code>:</code>)이 있으면 앞은 개념, 뒤는 설명으로 읽어요. 줄글은 핵심어를 찾아 빈칸으로 만들어요.</p>
      </section>

      ${savedHtml}
    `;

    const titleInput = $('#titleInput');
    const textInput = $('#textInput');
    const charCount = $('#charCount');
    const itemCount = $('#itemCount');

    function refreshCount() {
      const text = textInput.value;
      charCount.textContent = text.replace(/\s/g, '').length;
      const n = parseText(text).items.length;
      itemCount.textContent = n;
      S.draft.text = text;
      S.draft.title = titleInput.value;
    }
    refreshCount();

    textInput.addEventListener('input', refreshCount);
    titleInput.addEventListener('input', () => {
      S.draft.title = titleInput.value;
    });

    $('#sampleKor').addEventListener('click', () => {
      titleInput.value = '국어 문법 · 문장의 짜임';
      textInput.value = SAMPLE_KOR;
      refreshCount();
      toast('국어 문법 샘플을 넣었어요');
    });
    $('#sampleEng').addEventListener('click', () => {
      titleInput.value = '영단어 · 수능 빈출';
      textInput.value = SAMPLE_ENG;
      refreshCount();
      toast('영단어 샘플을 넣었어요');
    });

    setupPhotoOcr(textInput, refreshCount);

    $('#makeBtn').addEventListener('click', () => {
      const text = textInput.value.trim();
      if (!text) {
        toast('노트를 먼저 붙여넣어 주세요');
        textInput.focus();
        return;
      }
      const set = buildSet(text, titleInput.value);
      if (!set.items.length) {
        toast('퀴즈로 만들 내용을 찾지 못했어요');
        return;
      }
      S.set = set;
      S.draft = { title: set.title, text: set.text };
      renderPick();
    });

    appEl.querySelectorAll('[data-open]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-open');
        const entry = getSets().find((s) => s.id === id);
        if (!entry) return;
        S.set = buildSet(entry.text, entry.title);
        S.draft = { title: entry.title, text: entry.text };
        renderPick();
      });
    });

    appEl.querySelectorAll('[data-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-del');
        const entry = getSets().find((s) => s.id === id);
        if (!entry) return;
        if (!window.confirm('「' + entry.title + '」을(를) 삭제할까요? 오답 기록도 함께 사라져요.')) return;
        deleteSet(id);
        toast('삭제했어요');
        renderHome();
      });
    });
  }

  /* ─────────────────── 7-1. 사진 OCR 화면 연결 ─────────────────── */
  function setupPhotoOcr(textInput, refreshCount) {
    const box = $('#ocrBox');
    const btn = $('#photoBtn');
    const input = $('#photoInput');
    const thumbsEl = $('#ocrThumbs');
    const statusEl = $('#ocrStatus');
    const statusText = $('#ocrStatusText');
    const barEl = $('#ocrBar');
    const cancelBtn = $('#ocrCancel');
    if (!box || !btn || !input || !thumbsEl || !statusEl || !barEl) return;

    const state = { items: [], running: false, canceled: false, worker: null };

    const isImage = (f) =>
      !!f && (/^image\//.test(f.type || '') || /\.(jpe?g|png|webp|bmp|gif|heic|heif|tiff?)$/i.test(f.name || ''));

    function overallPct() {
      if (!state.items.length) return 0;
      let sum = 0;
      for (const it of state.items) {
        if (it.status === 'done' || it.status === 'fail') sum += 1;
        else if (it.status === 'run') sum += Math.max(0, Math.min(100, it.pct || 0)) / 100;
      }
      return Math.round((sum / state.items.length) * 100);
    }

    function renderThumbs() {
      if (!state.items.length) {
        thumbsEl.hidden = true;
        thumbsEl.innerHTML = '';
        return;
      }
      thumbsEl.hidden = false;
      thumbsEl.innerHTML = state.items
        .map((it) => {
          const mark = it.status === 'run' ? (it.pct || 0) + '%' : it.status === 'done' ? '✓' : it.status === 'fail' ? '!' : '';
          return `
        <figure class="ocr-thumb is-${it.status}">
          <img src="${it.url}" alt="올린 사진" />
          <figcaption>${mark}</figcaption>
        </figure>`;
        })
        .join('');
    }

    function setStatus(text, pct) {
      statusEl.hidden = false;
      statusText.textContent = text;
      barEl.style.width = Math.max(0, Math.min(100, pct || 0)) + '%';
    }

    function appendText(text) {
      if (!text) return false;
      const cur = textInput.value;
      textInput.value = cur.trim() ? cur.replace(/\s+$/, '') + '\n\n' + text : text;
      refreshCount();
      return true;
    }

    async function run(files) {
      if (state.running) {
        toast('지금 사진을 읽는 중이에요');
        return;
      }
      const list = Array.from(files || []).filter(isImage);
      if (!list.length) {
        toast('사진 파일을 골라 주세요');
        return;
      }

      state.items.forEach((it) => URL.revokeObjectURL(it.url));
      state.items = list.map((f) => ({ file: f, url: URL.createObjectURL(f), status: 'wait', pct: 0, text: '' }));
      state.running = true;
      state.canceled = false;
      if (cancelBtn) cancelBtn.hidden = false;
      renderThumbs();
      setStatus('사진 준비하는 중...', 0);

      let cancelReject = null;
      const cancelPromise = new Promise((_, reject) => {
        cancelReject = reject;
      });
      cancelPromise.catch(() => {}); // 중지 신호의 거부가 처리되지 않은 오류로 보이지 않게
      state.cancelSignal = () => {
        if (cancelReject) cancelReject(new Error('canceled'));
        cancelReject = null;
      };

      let chars = 0;
      let okImgs = 0;
      let failImgs = 0;

      try {
        const T = await loadTesseract();
        if (state.canceled) throw new Error('canceled');
        setStatus('인식 엔진 불러오는 중... 0%', 0);

        const worker = await Promise.race([
          T.createWorker('kor+eng', 1, {
            logger: (m) => {
              if (state.canceled || !m) return;
              const pct = Math.round((m.progress || 0) * 100);
              const cur = state.items.find((it) => it.status === 'run');
              let label = '';
              if (m.status === 'recognizing text') label = '글자 읽는 중... ' + pct + '%';
              else if (m.status === 'loading tesseract core') label = '인식 엔진 불러오는 중... ' + pct + '%';
              else if (m.status === 'initializing tesseract') label = '인식 엔진 준비 중...';
              else if (m.status === 'loading language traineddata') label = '한국어·영어 글자 데이터 준비 중... ' + pct + '%';
              else if (m.status === 'initializing api') label = '읽을 준비 중...';
              if (cur && m.status === 'recognizing text') {
                cur.pct = pct;
                renderThumbs();
              }
              if (label) setStatus(label, overallPct());
            },
            errorHandler: (e) => console.warn('[FlashQuiz OCR]', e),
          }),
          cancelPromise,
        ]);
        state.worker = worker;
        if (state.canceled) throw new Error('canceled');

        for (let i = 0; i < state.items.length; i++) {
          if (state.canceled) break;
          const it = state.items[i];
          it.status = 'run';
          it.pct = 0;
          renderThumbs();
          setStatus('글자 읽는 중... 0% (' + (i + 1) + '/' + state.items.length + ')', overallPct());
          try {
            const blob = await prepareImage(it.file, 2000);
            const res = await Promise.race([worker.recognize(blob), cancelPromise]);
            const text = cleanOcrText((res && res.data && res.data.text) || '');
            it.pct = 100;
            if (text && text.replace(/\s/g, '').length >= 2) {
              it.status = 'done';
              it.text = text;
              chars += text.replace(/\s/g, '').length;
              appendText(text);
              okImgs++;
            } else {
              it.status = 'fail';
              failImgs++;
            }
          } catch (e) {
            if (state.canceled) break;
            console.warn('[FlashQuiz OCR]', e);
            it.status = 'fail';
            failImgs++;
          }
          renderThumbs();
        }

        if (!state.canceled) {
          try {
            await worker.terminate();
          } catch (e) {
            /* 이미 멈춘 경우 */
          }
        }
        state.worker = null;

        if (state.canceled) {
          setStatus('사진 읽기를 멈췄어요', overallPct());
          toast('사진 읽기를 멈췄어요');
        } else if (okImgs) {
          setStatus(
            '사진 ' + okImgs + '장에서 ' + chars.toLocaleString() + '자를 읽었어요' +
              (failImgs ? ' · ' + failImgs + '장은 글자를 찾지 못했어요' : ''),
            100
          );
          textInput.focus();
          try {
            textInput.setSelectionRange(0, 0);
            textInput.scrollTop = 0;
          } catch (e) {
            /* 무시 */
          }
          toast('글자를 채웠어요 · 살짝 다듬고 퀴즈를 만들어 보세요');
        } else {
          setStatus('글자를 찾지 못했어요. 밝은 곳에서 다시 찍거나 더 선명한 사진으로 시도해 주세요.', 0);
          toast('사진에서 글자를 찾지 못했어요');
        }
      } catch (e) {
        if (state.worker) {
          try {
            await state.worker.terminate();
          } catch (e2) {
            /* 무시 */
          }
          state.worker = null;
        }
        if (state.canceled) {
          setStatus('사진 읽기를 멈췄어요', overallPct());
        } else {
          setStatus('사진 글자 읽기를 불러오지 못했어요. 인터넷 연결을 확인하고 다시 시도해 주세요.', 0);
          toast('사진 글자 읽기를 시작하지 못했어요');
        }
      } finally {
        state.running = false;
        state.canceled = false;
        state.cancelSignal = null;
        if (cancelBtn) cancelBtn.hidden = true;
      }
    }

    btn.addEventListener('click', () => input.click());
    input.addEventListener('change', () => {
      const files = input.files ? Array.from(input.files) : [];
      input.value = '';
      run(files);
    });

    ['dragenter', 'dragover'].forEach((ev) =>
      box.addEventListener(ev, (e) => {
        e.preventDefault();
        e.stopPropagation();
        box.classList.add('is-drag');
      })
    );
    ['dragleave', 'dragend'].forEach((ev) => box.addEventListener(ev, () => box.classList.remove('is-drag')));
    box.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      box.classList.remove('is-drag');
      const files = e.dataTransfer && e.dataTransfer.files;
      if (files && files.length) run(files);
    });

    if (cancelBtn) {
      cancelBtn.hidden = true;
      cancelBtn.addEventListener('click', () => {
        if (!state.running) return;
        state.canceled = true;
        setStatus('멈추는 중...', overallPct());
        state.items.forEach((it) => {
          if (it.status === 'run') {
            it.status = 'wait';
            it.pct = 0;
          }
        });
        renderThumbs();
        if (state.cancelSignal) state.cancelSignal();
        if (state.worker) {
          try {
            state.worker.terminate();
          } catch (e) {
            /* 무시 */
          }
          state.worker = null;
        }
      });
    }
  }

  /* ───────────────────────── 8. 모드 선택 ───────────────────────── */
  function renderPick() {
    show('pick');
    const s = S.set;
    if (!s) {
      renderHome();
      return;
    }
    const pairs = s.items.filter((i) => i.type === 'pair').length;
    const sents = s.items.length - pairs;
    const wrong = getWrong(s.key);
    const saved = isSaved(s.key);

    appEl.innerHTML = `
      <section class="card set-head">
        <div class="row between gap">
          <div style="min-width:0">
            <p class="eyebrow">퀴즈 세트</p>
            <h1 class="set-title">${esc(s.title)}</h1>
            <p class="set-meta">${s.items.length}문제 · 개념 ${pairs}개${sents ? ` · 문장 ${sents}개` : ''}</p>
          </div>
          <button class="icon-btn" id="editBtn" type="button" aria-label="다시 편집">✎</button>
        </div>
        <div class="row wrap gap-sm">
          <button class="chip-btn ${saved ? 'is-on' : ''}" id="saveBtn" type="button">${saved ? '저장됨 ✓' : '저장하기'}</button>
          <button class="chip-btn" id="shareBtn" type="button">공유 링크 복사</button>
          ${wrong.length ? `<button class="chip-btn" id="noteBtn" type="button">오답노트 ${wrong.length}</button>` : ''}
        </div>
      </section>

      <section class="modes">
        <button class="mode-card" type="button" data-mode="fill">
          <span class="mode-ico" aria-hidden="true">✎</span>
          <span class="mode-body">
            <span class="mode-name">빈칸 채우기</span>
            <span class="mode-desc">설명을 보고 개념을 직접 써 보기 · 힌트 있음</span>
          </span>
          <span class="mode-arrow" aria-hidden="true">›</span>
        </button>
        <button class="mode-card" type="button" data-mode="mcq">
          <span class="mode-ico" aria-hidden="true">☑</span>
          <span class="mode-body">
            <span class="mode-name">4지선다</span>
            <span class="mode-desc">보기 4개 중에 고르면 바로 채점</span>
          </span>
          <span class="mode-arrow" aria-hidden="true">›</span>
        </button>
        <button class="mode-card" type="button" data-mode="card">
          <span class="mode-ico" aria-hidden="true">⧉</span>
          <span class="mode-body">
            <span class="mode-name">플래시카드</span>
            <span class="mode-desc">눌러서 뒤집고 외웠음 / 다시 볼래요로 나누기</span>
          </span>
          <span class="mode-arrow" aria-hidden="true">›</span>
        </button>
      </section>

      ${
        wrong.length
          ? `<button class="btn warn block" id="reviewBtn" type="button">오답만 다시 풀기 (${wrong.length}문제)</button>`
          : ''
      }
      <div style="height:14px"></div>
      <button class="btn ghost block" id="newBtn" type="button">새 노트로 만들기</button>
    `;

    appEl.querySelectorAll('.mode-card').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.getAttribute('data-mode');
        if (mode === 'card') startCards(cardList(s.items));
        else startQuiz(mode, mode === 'fill' ? fillQuestions(s.items) : mcqQuestions(s.items));
      });
    });

    $('#editBtn').addEventListener('click', () => {
      S.draft = { title: s.title, text: s.text };
      renderHome();
    });
    $('#saveBtn').addEventListener('click', () => {
      saveSet(s);
      toast('이 브라우저에 저장했어요');
      renderPick();
    });
    $('#shareBtn').addEventListener('click', () => shareSet(s));
    const nb = $('#noteBtn');
    if (nb) nb.addEventListener('click', () => renderNote());
    const rb = $('#reviewBtn');
    if (rb) rb.addEventListener('click', () => startQuiz('review', getWrong(s.key).map(toQuestion)));
    $('#newBtn').addEventListener('click', () => {
      S.draft = { title: '', text: '' };
      S.set = null;
      renderHome();
    });
  }

  function toQuestion(rec) {
    return {
      kind: rec.kind,
      qid: rec.qid,
      prompt: rec.prompt,
      sub: rec.sub,
      sentence: rec.kind === 'fill' ? rec.sub.indexOf('____') >= 0 : false,
      answer: rec.answer,
      options: rec.options || null,
    };
  }

  /* ───────────────────────── 9. 공유 ───────────────────────── */
  async function shareSet(s) {
    const dlg = document.getElementById('shareDlg');
    const urlBox = document.getElementById('shareUrl');
    const warn = document.getElementById('shareWarn');
    try {
      const code = await packSet({ v: 1, t: s.title, x: s.text });
      const url = shareUrlFor(code);
      urlBox.value = url;
      const openLink = document.getElementById('shareOpen');
      if (openLink) openLink.href = url;
      warn.textContent = url.length > 8000 ? '내용이 길어 링크가 매우 길어요. 일부 앱에서는 잘릴 수 있어요.' : '';
      if (typeof dlg.showModal === 'function') dlg.showModal();
      try {
        await navigator.clipboard.writeText(url);
        toast('공유 링크를 복사했어요');
      } catch (e) {
        /* 클립보드가 막히면 창에서 직접 복사 */
      }
      urlBox.focus();
      urlBox.select();
    } catch (e) {
      toast('공유 링크를 만들지 못했어요');
    }
  }

  /* ───────────────────────── 10. 퀴즈 ───────────────────────── */
  function startQuiz(mode, questions) {
    if (!questions || !questions.length) {
      toast('문제가 없어요');
      return;
    }
    S.quiz = {
      mode: mode,
      questions: questions,
      i: 0,
      correct: 0,
      missed: [],
      checked: false,
      hinted: false,
      revealed: false,
      key: S.set.key,
      title: S.set.title,
    };
    renderQuiz();
  }

  const curQ = () => S.quiz.questions[S.quiz.i];

  function quizHeaderHtml() {
    const Q = S.quiz;
    const total = Q.questions.length;
    const pct = Math.round((Q.i / total) * 100);
    return `
      <section class="quiz-top">
        <button class="icon-btn" id="quitBtn" type="button" aria-label="그만두기">✕</button>
        <div class="progress"><div class="progress-bar" style="width:${pct}%"></div></div>
        <span class="counter">${Q.i + 1} / ${total}</span>
      </section>`;
  }

  function subHtml(q) {
    if (q.kind === 'fill' && q.sentence) {
      return `<p class="q-sentence">${esc(q.sub).replace(/____/g, '<span class="blank">____</span>')}</p>`;
    }
    if (q.kind === 'mcq' && q.sub && q.sub.indexOf('____') >= 0) {
      return `<p class="q-sentence">${esc(q.sub).replace(/____/g, '<span class="blank">____</span>')}</p>`;
    }
    return `<p class="q-def">${esc(q.sub)}</p>`;
  }

  function renderQuiz() {
    show('quiz');
    const Q = S.quiz;
    const q = curQ();
    if (!q) {
      renderResult();
      return;
    }
    const isFill = q.kind === 'fill';

    const bodyHtml = isFill
      ? `
        <form class="answer-row" id="answerForm" autocomplete="off">
          <input class="input" id="answerInput" type="text" placeholder="정답 입력" ${
            Q.checked ? 'disabled' : ''
          } value="${Q.lastInput ? esc(Q.lastInput) : ''}" />
          <button class="btn primary" id="submitBtn" type="submit">${Q.checked ? '다음' : '확인'}</button>
        </form>
        <div class="row gap-sm">
          <button class="chip-btn" id="hintBtn" type="button">힌트 보기</button>
          <button class="chip-btn" id="revealBtn" type="button">정답 보기</button>
        </div>
        <div id="feedback"></div>`
      : `
        <div class="options" id="options">
          ${q.options
            .map(
              (o, i) => `
            <button class="option" type="button" data-i="${i}">
              <span class="opt-key">${'ABCD'[i]}</span>
              <span class="opt-text">${esc(o)}</span>
            </button>`
            )
            .join('')}
        </div>
        <div id="feedback"></div>`;

    appEl.innerHTML = `
      ${quizHeaderHtml()}
      <section class="card quiz-card">
        <p class="quiz-prompt">${esc(q.prompt)}</p>
        ${subHtml(q)}
        ${bodyHtml}
      </section>
    `;

    $('#quitBtn').addEventListener('click', () => {
      if (window.confirm('여기서 그만둘까요? 지금까지 푼 결과는 오답노트에 남아요.')) renderPick();
    });

    if (isFill) {
      const form = $('#answerForm');
      const input = $('#answerInput');
      form.addEventListener('submit', (ev) => {
        ev.preventDefault();
        if (Q.checked) nextQuestion();
        else submitFill();
      });
      $('#hintBtn').addEventListener('click', () => {
        if (Q.checked) return;
        Q.hinted = true;
        showFeedback('<b>힌트</b> ' + esc(hintFor(q.answer)), 'info');
      });
      $('#revealBtn').addEventListener('click', () => {
        if (Q.checked) return;
        Q.revealed = true;
        Q.lastInput = input ? input.value : '';
        gradeFill(true);
      });
      if (Q.checked) renderFillFeedback();
      else if (input) input.focus();
    } else {
      appEl.querySelectorAll('.option').forEach((btn) => {
        btn.addEventListener('click', () => {
          if (Q.checked) return;
          const idx = Number(btn.getAttribute('data-i'));
          gradeMcq(idx);
        });
      });
      if (Q.checked) {
        markMcq(q.options.indexOf(q.answer), Q.pickedIndex);
        renderMcqFeedback();
      }
    }
  }

  function showFeedback(html, cls) {
    const fb = $('#feedback');
    if (!fb) return;
    fb.innerHTML = `<div class="feedback ${cls}">${html}</div>`;
  }

  function submitFill() {
    gradeFill(false);
  }

  function gradeFill(revealed) {
    const Q = S.quiz;
    const q = curQ();
    const input = $('#answerInput');
    const userAnswer = revealed ? (input ? input.value : '') : (input ? input.value.trim() : '');
    if (!revealed && !userAnswer) {
      toast('정답을 입력해 주세요');
      if (input) input.focus();
      return;
    }
    const ok = !revealed && isCorrect(userAnswer, q.answer);
    Q.checked = true;
    Q.lastInput = userAnswer;
    Q.result = ok;
    Q.userAnswer = userAnswer;
    if (input) input.disabled = true;
    const sb = $('#submitBtn');
    if (sb) sb.textContent = Q.i + 1 >= Q.questions.length ? '결과 보기' : '다음';
    const hb = $('#hintBtn');
    if (hb) hb.style.display = 'none';
    const rvb = $('#revealBtn');
    if (rvb) rvb.style.display = 'none';
    recordAnswer(q, ok, userAnswer);
    if (revealed) {
      showFeedback(
        `<b>정답은 「${esc(q.answer)}」</b><span class="fb-answer">정답을 확인했으니 오답노트에 담았어요.</span>`,
        'bad'
      );
    } else {
      renderFillFeedback();
    }
  }

  function renderFillFeedback() {
    const Q = S.quiz;
    const q = curQ();
    if (Q.result) {
      showFeedback(`<b>정답이에요! 🎉</b>`, 'good');
    } else {
      showFeedback(
        `<b>아쉬워요</b><span class="fb-answer">정답: ${esc(q.answer)}</span>`,
        'bad'
      );
    }
  }

  function markMcq(correctIndex, pickedIndex) {
    const opts = appEl.querySelectorAll('.option');
    opts.forEach((btn, i) => {
      btn.disabled = true;
      if (i === correctIndex) btn.classList.add('correct');
      else if (i === pickedIndex) btn.classList.add('wrong');
      else btn.classList.add('dim');
    });
  }

  function gradeMcq(picked) {
    const Q = S.quiz;
    const q = curQ();
    const ok = norm(q.options[picked]) === norm(q.answer);
    Q.checked = true;
    Q.pickedIndex = picked;
    Q.result = ok;
    Q.userAnswer = q.options[picked];
    markMcq(q.options.indexOf(q.answer), picked);
    recordAnswer(q, ok, q.options[picked]);
    renderMcqFeedback();
  }

  function renderMcqFeedback() {
    const Q = S.quiz;
    const q = curQ();
    const fb = $('#feedback');
    if (!fb) return;
    const isLast = Q.i + 1 >= Q.questions.length;
    fb.innerHTML = `
      <div class="feedback ${Q.result ? 'good' : 'bad'}">
        ${Q.result ? '<b>정답이에요! 🎉</b>' : `<b>아쉬워요</b><span class="fb-answer">정답: ${esc(q.answer)}</span>`}
      </div>
      <div class="next-row">
        <button class="btn primary" id="nextBtn" type="button">${isLast ? '결과 보기' : '다음 문제'}</button>
      </div>`;
    const nb = $('#nextBtn');
    if (nb) nb.addEventListener('click', nextQuestion);
  }

  function recordAnswer(q, ok, userAnswer) {
    const Q = S.quiz;
    if (ok) {
      Q.correct++;
      removeWrong(Q.key, q.qid);
    } else {
      Q.missed.push({ q: q, userAnswer: userAnswer || '' });
      addWrong(Q.key, q);
    }
  }

  function nextQuestion() {
    const Q = S.quiz;
    if (!Q || !Q.checked) return;
    Q.i++;
    Q.checked = false;
    Q.result = null;
    Q.lastInput = '';
    Q.pickedIndex = null;
    if (Q.i >= Q.questions.length) renderResult();
    else renderQuiz();
  }

  /* ───────────────────────── 11. 결과 ───────────────────────── */
  function renderResult() {
    show('result');
    const Q = S.quiz;
    const total = Q.questions.length;
    const pct = total ? Math.round((Q.correct / total) * 100) : 0;
    const missed = Q.missed;
    let title = '잘했어요!';
    let sub = '한 번 더 돌리면 더 오래 남아요.';
    if (pct === 100) {
      title = '완벽해요! 🎉';
      sub = '전부 맞혔어요. 이 세트는 이제 저장해 두고 가끔만 봐도 돼요.';
    } else if (pct >= 70) {
      title = '거의 다 왔어요';
      sub = '틀린 것만 다시 풀면 금방 굳어요.';
    } else if (pct >= 40) {
      title = '조금 더 하면 돼요';
      sub = '오답만 다시 풀기로 약한 부분부터 잡아 봐요.';
    } else {
      title = '괜찮아요, 여기서부터';
      sub = '오답노트에 다 담아 뒀어요. 오답만 다시 풀어 봐요.';
    }

    const missedHtml = missed.length
      ? `
      <section class="card">
        <h2 class="card-title">틀린 문제 <span class="badge" style="background:var(--bad-soft);color:var(--bad)">${missed.length}</span></h2>
        <ul class="miss-list">
          ${missed
            .map(
              (m) => `
            <li class="miss-item">
              <span class="miss-q">${esc(m.q.sub || m.q.prompt)}</span>
              <span class="miss-a">정답: ${esc(m.q.answer)}</span>
              ${m.userAnswer ? `<span class="miss-mine"> 내 답: ${esc(m.userAnswer)}</span>` : ''}
            </li>`
            )
            .join('')}
        </ul>
      </section>`
      : '';

    appEl.innerHTML = `
      <section class="card result-hero">
        <div class="score-ring" style="--pct:${pct}">
          <div class="score-num">${pct}<small>%</small></div>
        </div>
        <h1 class="result-title">${title}</h1>
        <p class="result-sub">${Q.correct} / ${total} 문제 정답 · ${sub}</p>
      </section>
      ${missedHtml}
      <div class="row gap" style="margin-bottom:10px">
        ${
          missed.length
            ? `<button class="btn warn" id="reviewBtn" type="button" style="flex:1">오답만 다시 풀기</button>`
            : ''
        }
        <button class="btn primary" id="againBtn" type="button" style="flex:1">같은 모드 한 번 더</button>
      </div>
      <button class="btn ghost block" id="pickBtn" type="button">모드 선택으로</button>
    `;

    const rb = $('#reviewBtn');
    if (rb) rb.addEventListener('click', () => startQuiz('review', missed.map((m) => m.q)));
    $('#againBtn').addEventListener('click', () => {
      const mode = Q.mode === 'mcq' ? 'mcq' : 'fill';
      startQuiz(mode, mode === 'fill' ? fillQuestions(S.set.items) : mcqQuestions(S.set.items));
    });
    $('#pickBtn').addEventListener('click', renderPick);
  }

  /* ───────────────────────── 12. 플래시카드 ───────────────────────── */
  function startCards(list) {
    if (!list || !list.length) {
      toast('카드가 없어요');
      return;
    }
    S.cards = { list: list, i: 0, known: 0, again: [], flipped: false, total: list.length };
    renderCard();
  }

  function renderCard() {
    show('card');
    const C = S.cards;
    if (!C) {
      renderPick();
      return;
    }
    if (C.i >= C.list.length) {
      renderCardDone();
      return;
    }
    const c = C.list[C.i];
    const pct = Math.round((C.i / C.list.length) * 100);

    appEl.innerHTML = `
      <section class="quiz-top">
        <button class="icon-btn" id="quitBtn" type="button" aria-label="그만두기">✕</button>
        <div class="progress"><div class="progress-bar" style="width:${pct}%"></div></div>
        <span class="counter">${C.i + 1} / ${C.list.length}</span>
      </section>
      <div class="flip-wrap">
        <button class="flip-card ${C.flipped ? 'flipped' : ''}" id="flipCard" type="button" aria-label="카드를 눌러 뒤집기">
          <div class="flip-inner">
            <div class="flip-face front">
              <span class="flip-tag">${esc(c.tag)}</span>
              <p>${esc(c.front).replace(/____/g, '<span class="blank">____</span>')}</p>
              <span class="flip-hint">눌러서 뒤집기</span>
            </div>
            <div class="flip-face back">
              <span class="flip-tag">정답</span>
              <p>${esc(c.back)}</p>
            </div>
          </div>
        </button>
      </div>
      <div class="row gap card-actions">
        <button class="btn ghost" id="againBtn" type="button">다시 볼래요</button>
        <button class="btn primary" id="knowBtn" type="button">외웠어요</button>
      </div>
      <p class="center small muted" style="margin-top:14px">카드를 누르면 뒤집혀요 · Space 키로도 돼요</p>
    `;

    $('#flipCard').addEventListener('click', () => {
      C.flipped = !C.flipped;
      $('#flipCard').classList.toggle('flipped', C.flipped);
    });
    $('#knowBtn').addEventListener('click', () => classifyCard(true));
    $('#againBtn').addEventListener('click', () => classifyCard(false));
    $('#quitBtn').addEventListener('click', () => {
      if (window.confirm('그만둘까요?')) renderPick();
    });
  }

  function classifyCard(known) {
    const C = S.cards;
    const c = C.list[C.i];
    if (known) C.known++;
    else C.again.push(c);
    C.i++;
    C.flipped = false;
    if (C.i >= C.list.length) renderCardDone();
    else renderCard();
  }

  function renderCardDone() {
    const C = S.cards;
    const total = C.total;
    const pct = total ? Math.round((C.known / total) * 100) : 0;
    appEl.innerHTML = `
      <section class="card result-hero">
        <div class="score-ring" style="--pct:${pct}">
          <div class="score-num">${C.known}<small>/${total}</small></div>
        </div>
        <h1 class="result-title">${C.again.length ? '외운 카드와 남은 카드를 나눴어요' : '전부 외웠어요! 🎉'}</h1>
        <p class="result-sub">외웠어요 ${C.known}장 · 다시 볼래요 ${C.again.length}장</p>
      </section>
      ${
        C.again.length
          ? `<button class="btn primary block" id="againRound" type="button" style="margin-bottom:10px">다시 볼 카드 ${C.again.length}장 다시 보기</button>`
          : ''
      }
      <button class="btn ghost block" id="flipAgainBtn" type="button" style="margin-bottom:10px">처음부터 다시</button>
      <button class="btn ghost block" id="pickBtn" type="button">모드 선택으로</button>
    `;
    const ar = $('#againRound');
    if (ar) ar.addEventListener('click', () => startCards(C.again.slice()));
    $('#flipAgainBtn').addEventListener('click', () => startCards(cardList(S.set.items)));
    $('#pickBtn').addEventListener('click', renderPick);
  }

  /* ───────────────────────── 13. 오답노트 ───────────────────────── */
  function renderNote() {
    show('note');
    const s = S.set;
    const list = getWrong(s.key);
    appEl.innerHTML = `
      <section class="quiz-top">
        <button class="icon-btn" id="backBtn" type="button" aria-label="뒤로">←</button>
        <h1 style="font-size:17px;font-weight:850">오답노트</h1>
      </section>
      <section class="card">
        <p class="eyebrow">${esc(s.title)}</p>
        <p class="muted" style="margin:0">틀린 문제 ${list.length}개 · 맞히면 이 목록에서 사라져요.</p>
      </section>
      ${
        list.length
          ? `<section class="card">
              <ul class="miss-list">
                ${list
                  .map(
                    (r) => `
                  <li class="miss-item">
                    <span class="miss-q">${esc(r.sub || r.prompt)}</span>
                    <span class="miss-a">정답: ${esc(r.answer)}</span>
                  </li>`
                  )
                  .join('')}
              </ul>
            </section>
            <button class="btn primary block" id="reviewBtn" type="button" style="margin-bottom:10px">오답만 다시 풀기</button>
            <button class="btn ghost block" id="clearBtn" type="button">오답 기록 지우기</button>`
          : `<section class="card center">
              <p class="muted">아직 오답이 없어요. 퀴즈를 풀고 틀린 문제가 생기면 여기에 모여요.</p>
              <button class="btn ghost" id="backBtn2" type="button">돌아가기</button>
            </section>`
      }
    `;

    $('#backBtn').addEventListener('click', renderPick);
    const b2 = $('#backBtn2');
    if (b2) b2.addEventListener('click', renderPick);
    const rb = $('#reviewBtn');
    if (rb) rb.addEventListener('click', () => startQuiz('review', getWrong(s.key).map(toQuestion)));
    const cb = $('#clearBtn');
    if (cb)
      cb.addEventListener('click', () => {
        if (!window.confirm('오답 기록을 모두 지울까요?')) return;
        clearWrong(s.key);
        toast('오답 기록을 지웠어요');
        renderNote();
      });
  }

  /* ───────────────────────── 14. 공유 링크로 열기 ───────────────────────── */
  async function loadFromHash() {
    const m = String(location.hash || '').match(/[#&]q=([^&]+)/);
    if (!m) return false;
    let code = m[1];
    try {
      code = decodeURIComponent(code);
    } catch (e) {
      /* 이미 풀린 문자열 */
    }
    try {
      const data = await unpackSet(code);
      if (!data || !data.x) return false;
      const set = buildSet(data.x, data.t || '');
      if (!set.items.length) return false;
      S.set = set;
      S.draft = { title: set.title, text: set.text };
      renderPick();
      toast('공유된 퀴즈를 불러왔어요');
      return true;
    } catch (e) {
      toast('공유 링크를 읽지 못했어요');
      return false;
    }
  }

  /* ───────────────────────── 15. 시작 ───────────────────────── */
  function init() {
    const helpDlg = document.getElementById('helpDlg');
    const shareDlg = document.getElementById('shareDlg');

    document.getElementById('helpBtn').addEventListener('click', () => {
      if (typeof helpDlg.showModal === 'function') helpDlg.showModal();
    });
    document.getElementById('helpClose').addEventListener('click', () => helpDlg.close());
    document.getElementById('brandBtn').addEventListener('click', () => {
      if (S.set && S.view !== 'home') {
        S.draft = { title: S.set.title, text: S.set.text };
      }
      renderHome();
    });

    if (shareDlg) {
      document.getElementById('shareClose').addEventListener('click', () => shareDlg.close());
      document.getElementById('shareCopy').addEventListener('click', async () => {
        const box = document.getElementById('shareUrl');
        box.select();
        try {
          await navigator.clipboard.writeText(box.value);
          toast('복사했어요');
        } catch (e) {
          try {
            document.execCommand('copy');
            toast('복사했어요');
          } catch (e2) {
            toast('길게 눌러 직접 복사해 주세요');
          }
        }
      });
      document.getElementById('shareOpen').addEventListener('click', (ev) => {
        const box = document.getElementById('shareUrl');
        const link = ev.currentTarget;
        if (link && link.tagName === 'A' && box.value) {
          link.href = box.value;
        } else {
          ev.preventDefault();
          if (box.value) window.open(box.value, '_blank', 'noopener');
        }
      });
    }

    [helpDlg, shareDlg].forEach((dlg) => {
      if (!dlg) return;
      dlg.addEventListener('click', (ev) => {
        if (ev.target === dlg) dlg.close();
      });
    });

    document.addEventListener('keydown', (ev) => {
      const t = ev.target;
      if (t && t.closest && t.closest('button')) return; // 버튼은 기본 동작에 맡긴다
      if (S.view === 'quiz' && S.quiz && S.quiz.checked && ev.key === 'Enter') {
        ev.preventDefault();
        nextQuestion();
      } else if (S.view === 'card' && S.cards && ev.key === ' ') {
        const card = document.getElementById('flipCard');
        if (card) {
          ev.preventDefault();
          card.click();
        }
      }
    });

    loadFromHash().then((loaded) => {
      if (!loaded) renderHome();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
