"use client";

import { useEffect, type RefObject } from "react";
import { gsap } from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";

// Langage d'apparition commun à toutes les sections (une seule fois, jamais à rebours) :
// - [data-reveal] : fondu montant léger. Les titres de section restent fixes.
// Mouvement réduit : rien n'est caché ni animé.
export const REVEAL = {
  items: { duration: 1.1, ease: "power2.out", y: 32 },
} as const;

export function useReveal(root: RefObject<HTMLElement | null>) {
  useEffect(() => {
    gsap.registerPlugin(ScrollTrigger);
    const el = root.current;
    if (!el) return;
    const ctx = gsap.context(() => {
      gsap.matchMedia().add("(prefers-reduced-motion: no-preference)", () => {
        el.querySelectorAll<HTMLElement>("[data-reveal]").forEach((item) => {
          gsap.fromTo(
            item,
            { y: REVEAL.items.y, opacity: 0 },
            {
              y: 0,
              opacity: 1,
              duration: REVEAL.items.duration,
              ease: REVEAL.items.ease,
              immediateRender: true,
              clearProps: "transform,opacity",
              scrollTrigger: { trigger: item, start: "top 90%", once: true },
            },
          );
        });
      });
    }, el);
    return () => ctx.revert();
  }, [root]);
}
