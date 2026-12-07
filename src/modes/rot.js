import { AppState } from '../utils/storage.js';

const ROT_TRANSFORMS = {
  skibidi: {
    fn: (text) => text
      .replace(/\bgood\b/gi, "sigma")
      .replace(/\bbad\b/gi, "beta")
      .replace(/\bman\b/gi, "sigma")
      .replace(/\bperson\b/gi, "NPC")
      .replace(/\bpeople\b/gi, "NPCs")
      .replace(/\bthought\b/gi, "brainrot")
      .replace(/\bsaid\b/gi, "yapped")
      .replace(/\bwalked\b/gi, "did the griddy to")
      .replace(/\bran\b/gi, "speed-ran")
      .replace(/\bfear\b/gi, "no cap anxiety")
      .replace(/\blove\b/gi, "W rizz energy")
      .replace(/\btruth\b/gi, "real talk fr fr")
      .replace(/\bdeath\b/gi, "getting ratio'd permanently")
      .replace(/\blife\b/gi, "this era")
      .replace(/\bworld\b/gi, "the lore")
      .replace(/\bking\b/gi, "gigachad")
      .replace(/\bgreat\b/gi, "bussin no cap")
      .replace(/\bterrible\b/gi, "L + ratio")
  },
  emoji: {
    fn: (text, intensity, random) => {
      const pool = [
        '\u{1F480}', '\u{1F62D}', '\u{1F64F}', '\u{1F525}', '\u2757',
        '\u2728', '\u{1F5FF}', '\u{1F624}', '\u{1FAE1}', '\u{1F921}',
        '\u{1F485}',
      ];
      return text.replace(/([.!?,;])/g, (match) => {
        return random() < 0.3 * (intensity / 100) ? `${match} ${pool[Math.floor(random() * pool.length)]}` : match;
      });
    }
  },
  caps: {
    fn: (text, intensity, random) => text.replace(/[\p{L}\p{M}]+/gu, (word) =>
      (random() < 0.15 * (intensity / 100) && word.length > 4) ? word.toUpperCase() : word
    )
  },
  abbrev: {
    fn: (text) => text
      .replace(/\bto be honest\b/gi, "ngl")
      .replace(/\bhonestly\b/gi, "lowkey")
      .replace(/\bvery\b/gi, "so fr")
      .replace(/\bI think\b/gi, "imo")
      .replace(/\bbecause\b/gi, "bc")
      .replace(/\bsomething\b/gi, "smth")
      .replace(/\beveryone\b/gi, "everyone fr fr")
      .replace(/\blaughed\b/gi, "was dead")
      .replace(/\bshocked\b/gi, "ate no crumbs")
      .replace(/\bunderstood\b/gi, "understood the assignment")
  },
  enders: {
    fn: (text, intensity, random) => {
      const pool = [
        ' no cap.', ' fr fr.', ' (this is real).', ' ratio.', ' W behavior.',
        ' based.', ' slay.', ' main character behavior.', ' on god.', ' NOT THE DRAMA.',
      ];
      return text.replace(/\. /g, (match) => random() < 0.4 * (intensity / 100) ? pool[Math.floor(random() * pool.length)] + ' ' : match);
    },
  },
  glitch: {
    fn: (text, intensity, random) => {
      const map = { e: '\u1EBD', a: '\u00E4', o: '\u00F6' };
      return text.replace(/[eao]/g, (character) => (random() < 0.05 * (intensity / 100) && map[character]) ? map[character] : character);
    },
  },
};

let controlsBound = false;

function intensityLabel(value) {
  if (value <= 20) return 'Chronically Online';
  if (value <= 50) return 'Deep in the Lore';
  if (value <= 80) return 'Terminal Brainrot';
  return 'ACTUALLY COOKED';
}

function createSeededRandom(seedSource) {
  let seed = 2166136261;
  for (const character of seedSource) {
    seed ^= character.codePointAt(0);
    seed = Math.imul(seed, 16777619);
  }

  return () => {
    seed += 0x6D2B79F5;
    let value = seed;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

export function initROTMode(onApply, onRestore) {
  const intensitySlider = document.getElementById('rot-intensity');
  intensitySlider.value = String(AppState.rot.intensity);
  document.getElementById('rot-label').innerText = intensityLabel(Number(AppState.rot.intensity));

  const pills = document.querySelectorAll('.rot-pill');
  pills.forEach((btn) => {
    const key = btn.dataset.transform;
    const active = !!AppState.rot.transforms[key];
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });

  if (controlsBound) {
    return;
  }

  pills.forEach((btn) => {
    const key = btn.dataset.transform;
    btn.addEventListener('click', () => {
      AppState.rot.transforms[key] = !AppState.rot.transforms[key];
      const active = !!AppState.rot.transforms[key];
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  });

  intensitySlider.addEventListener('input', (e) => {
    AppState.rot.intensity = Number(e.target.value);
    document.getElementById('rot-label').innerText = intensityLabel(Number(e.target.value));
  });

  document.getElementById('rot-apply').addEventListener('click', () => onApply?.());
  document.getElementById('rot-restore').addEventListener('click', () => {
    AppState.rot.active = false;
    onRestore?.();
  });

  controlsBound = true;
}

export function applyROTTransforms(text, intensity, transforms) {
  if (!text || typeof text !== 'string') {
    return text || '';
  }

  const container = document.createElement('div');
  container.innerHTML = text;
  const enabledTransforms = Object.keys(ROT_TRANSFORMS).filter((key) => transforms?.[key]);
  const random = createSeededRandom(`${text}\u0000${intensity}\u0000${enabledTransforms.join(',')}`);
  const excluded = 'code, kbd, pre, samp, script, style, textarea';
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent || parent.closest(excluded) || !node.nodeValue?.trim()) {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  const textNodes = [];
  let current = walker.nextNode();
  while (current) {
    textNodes.push(current);
    current = walker.nextNode();
  }

  for (const node of textNodes) {
    let result = node.nodeValue || '';
    for (const key of enabledTransforms) {
      const transform = ROT_TRANSFORMS[key];
      if (transform) {
        result = transform.fn(result, intensity, random);
      }
    }
    node.nodeValue = result;
  }

  return container.innerHTML;
}
