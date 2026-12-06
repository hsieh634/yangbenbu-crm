'use client';

import { useEffect, useRef, useState } from 'react';

/** 量測容器寬度，讓 SVG 依實際寬度繪製（線寬、字級不會被縮放） */
export function useWidth<T extends HTMLElement>(fallback = 600) {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(
      ([entry]) => entry && setWidth(Math.max(240, entry.contentRect.width)),
    );
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return { ref, width };
}
