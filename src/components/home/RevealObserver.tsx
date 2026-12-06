"use client";
import { useEffect } from "react";

/**
 * Scroll reveal for server-rendered markup: elements with [data-reveal] fade up once they enter the viewport
 * (styles in globals.css, which also switch it off under prefers-reduced-motion). Optional data-reveal-delay in ms.
 */
export default function RevealObserver() {
  useEffect(() => {
    const els = Array.from(document.querySelectorAll<HTMLElement>("[data-reveal]:not([data-shown])"));
    const show = (el: HTMLElement) => el.setAttribute("data-shown", "");
    if (!("IntersectionObserver" in window) || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      els.forEach(show);
      return;
    }
    els.forEach((el) => el.dataset.revealDelay && el.style.setProperty("--reveal-delay", `${el.dataset.revealDelay}ms`));
    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) {
            show(e.target as HTMLElement);
            io.unobserve(e.target);
          }
        }
      },
      { rootMargin: "0px 0px -6% 0px", threshold: 0.08 },
    );
    els.forEach((el) => io.observe(el));
    return () => io.disconnect();
  }, []);
  return null;
}
