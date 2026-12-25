// Standalone sharp rectangular red Flipboard hashtag badge component (#e12627).
// Zero side effects on import. Uses Tailwind CSS utility classes only (no separate CSS file).
// Anchored bottom-left inside any `relative` image container.

import React from 'react';

function isSafeImageSrc(src) {
  if (typeof src !== 'string') return false;
  const trimmed = src.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function formatTagLabel(tag) {
  const cleaned = String(tag || '').replace(/^#+/, '').trim();
  if (!cleaned) return '';
  return `# ${cleaned.toUpperCase()}`;
}

/**
 * Sharp rectangular red hashtag badge anchored bottom-left of its parent container.
 * Place inside a wrapper element with `relative` positioning.
 */
export function FlipboardTagBadge({ tag = 'NEWS', className = '' }) {
  const label = formatTagLabel(tag);
  if (!label) return null;

  return (
    <span
      className={`pointer-events-none absolute bottom-3 left-3 z-10 inline-block select-none rounded-none bg-[#e12627] px-2.5 py-1 text-xs font-extrabold uppercase leading-none tracking-wider text-white shadow-sm ${className}`.trim()}
    >
      {label}
    </span>
  );
}

/**
 * Convenience image container pairing a protocol-checked <img> with the bottom-left badge.
 */
export function FlipboardImageWithTagBadge({
  src,
  alt = '',
  tag = 'NEWS',
  className = '',
  imgClassName = '',
}) {
  const safeSrc = isSafeImageSrc(src) ? src : '';

  return (
    <div className={`relative overflow-hidden rounded-none bg-slate-900 ${className}`.trim()}>
      {safeSrc ? (
        <img
          src={safeSrc}
          alt={alt}
          className={`block h-full w-full object-cover ${imgClassName}`.trim()}
          loading="lazy"
          referrerPolicy="no-referrer"
        />
      ) : null}
      <FlipboardTagBadge tag={tag} />
    </div>
  );
}

export default FlipboardTagBadge;
