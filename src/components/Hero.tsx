"use client";

import { useEffect, useRef, useState } from "react";
import { gsap } from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import { site, siteCopy } from "@/data/site";
import { ui, type Lang } from "@/i18n";
import { InfinityCore, type InfinityCoreHandle } from "@/components/core/InfinityCore";

gsap.registerPlugin(ScrollTrigger);

// Scène A — l'entrée, INFINITE — R.N.
// Deux zones qui ne se chevauchent jamais : le noyau (en haut sur mobile, à droite
// sur desktop) et le texte. Tout le contenu est dans le HTML dès le chargement.
// Le texte (nom, rôles, phrase, boutons) est visible dès le premier affichage :
// l'intro n'anime que le noyau.
//
// Intro du noyau (une fois par session, 4,4 s, posée ; pas de bouton « Passer » —
// défiler, toucher l'écran ou appuyer sur une touche la termine aussitôt) :
//   0,0–1,0 s  un point de lumière respire ; la scène, vue de biais, entame un lent quart de tour
//   1,0–3,6 s  une pointe de lumière écrit la signature RN (étincelles)
//   1,8–4,0 s  le verre se forme autour du trait

const INTRO_KEY = "rn-intro-vue";
const GLYPHS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789#%&/<>_";

/** Texte qui se décode lettre par lettre, de gauche à droite (rôles sous le nom). */
function scramble(el: HTMLElement, duration: number, delay: number) {
  const final = el.dataset.text ?? el.textContent ?? "";
  const state = { p: 0 };
  const noise = () => {
    const done = Math.floor(state.p * final.length);
    let out = final.slice(0, done);
    for (let i = done; i < final.length; i++) {
      out += final[i] === " " ? " " : GLYPHS[(Math.random() * GLYPHS.length) | 0];
    }
    el.textContent = out;
  };
  // brouillé tout de suite : on ne voit jamais le texte final avant le décodage
  noise();
  return gsap.to(state, {
    p: 1,
    duration,
    delay,
    ease: "none",
    onUpdate: noise,
    onComplete: () => {
      el.textContent = final;
    },
  });
}

export function Hero({ lang }: { lang: Lang }) {
  const t = ui[lang];
  const copy = siteCopy[lang];
  const root = useRef<HTMLElement>(null);
  const core = useRef<InfinityCoreHandle>(null);
  const finishRef = useRef<() => void>(() => {});
  const [intro, setIntro] = useState(false);
  const [tracing, setTracing] = useState(false);
  const words = site.name.split(" ");

  useEffect(() => {
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let seen = false;
    try {
      seen = sessionStorage.getItem(INTRO_KEY) === "1";
    } catch {
      /* stockage indisponible : on joue l'intro */
    }

    const ctx = gsap.context(() => {
      const endIntroClass = () => document.documentElement.classList.remove("intro");
      if (reduced || seen) {
        endIntroClass();
        core.current?.setDraw(1);
      } else {
        try {
          sessionStorage.setItem(INTRO_KEY, "1");
        } catch {
          /* rien */
        }
        setIntro(true);
        setTracing(true);
        core.current?.setDraw(0);

        const trace = { d: 0 };
        const tl = gsap.timeline({
          defaults: { ease: "power3.out" },
          onComplete: () => finishRef.current(),
        });
        // 1. un point de lumière respire (CSS), la scène est vue de biais et fait un lent quart de tour
        tl.fromTo(".h-turn", { rotateY: -26, rotateX: 7, scale: 0.94 }, { rotateY: 0, rotateX: 0, scale: 1, duration: 4.4, ease: "sine.inOut", clearProps: "transform" }, 0)
          // 2. une pointe de lumière écrit la signature
          .to(trace, { d: 1, duration: 2.6, ease: "sine.inOut", onUpdate: () => core.current?.setDraw(trace.d) }, 1.0)
          // 3. le verre se forme autour du trait
          .fromTo(
            ".core-glass",
            { opacity: 0.06, filter: "blur(14px)", scale: 1.08 },
            { opacity: 1, filter: "blur(0px)", scale: 1, duration: 2.2, ease: "power2.out", immediateRender: true, clearProps: "filter,transform" },
            1.8,
          )
          .add(() => {
            setTracing(false);
            endIntroClass();
          }, 3.75);

        // fin immédiate : défilement, toucher, clavier
        finishRef.current = () => {
          if (tl.progress() < 1) tl.progress(1);
          core.current?.setDraw(1);
          setTracing(false);
          setIntro(false);
          endIntroClass();
          gsap.set(".core-glass, .h-turn", { clearProps: "filter,transform,opacity" });
          events.forEach((ev) => window.removeEventListener(ev, onUser));
        };
        const onUser = () => finishRef.current();
        const events = ["wheel", "touchstart", "keydown"] as const;
        events.forEach((ev) => window.addEventListener(ev, onUser, { passive: true, once: true }));
      }

      // rôles sous le nom : ils se décodent avant de s'afficher, à chaque visite
      if (!reduced) {
        gsap.utils.toArray<HTMLElement>(".h-role").forEach((r, i) => scramble(r, 0.9, 0.1 + i * 0.3));
      }

      // sortie au défilement : le noyau recule, le texte s'éloigne (scroll naturel, sans épinglage)
      gsap.matchMedia().add("(prefers-reduced-motion: no-preference)", () => {
        gsap
          .timeline({ scrollTrigger: { trigger: root.current, start: "top top", end: "bottom top", scrub: 0.5 } })
          .to(".h-core-inner", { scale: 0.86, opacity: 0.2, yPercent: -10, ease: "none" }, 0)
          .to(".h-text", { yPercent: -12, opacity: 0.4, ease: "none" }, 0);
      });
    }, root);

    return () => {
      finishRef.current = () => {};
      ctx.revert();
    };
  }, []);

  return (
    <section
      ref={root}
      id="accueil"
      data-intro={intro || undefined}
      aria-labelledby="titre-accueil"
      className="hero relative flex min-h-[100svh] items-center overflow-hidden pt-14 md:pt-16"
    >
      <div className="wrap grid w-full items-center gap-4 py-6 md:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)] md:gap-10 md:py-10">
        {/* ===== noyau ===== */}
        <div className="h-core md:order-2">
          <div className="h-core-inner mx-auto w-full max-w-[calc(34svh*4/3)] [@media(max-height:700px)]:max-w-[calc(27svh*4/3)] md:max-w-none md:[@media(max-height:700px)]:max-w-none">
            {/* la scène : une carte cadrée où l'objet vit */}
            <div className="h-stage [perspective:1100px]">
              <div className="h-turn">
                <InfinityCore ref={core} tracing={tracing} defer={intro} />
              </div>
            </div>
          </div>
        </div>

        {/* ===== texte ===== */}
        <div className="h-text md:order-1">
          <p className="h-eyebrow eyebrow flex items-baseline gap-2">
            <span>Infinite</span>
            <span aria-hidden className="text-lime">—</span>
            <span>R.N.</span>
          </p>
          <h1
            id="titre-accueil"
            aria-label={site.name}
            className="display mt-3 text-[clamp(46px,13.5vw,64px)] [perspective:900px] md:text-[clamp(64px,7.2vw,124px)]"
          >
            {words.map((w, wi) => (
              <span key={wi} aria-hidden className="block whitespace-nowrap [transform-style:preserve-3d]">
                {Array.from(w).map((c, ci) => (
                  <span key={ci} className="h-letter inline-block">
                    {c}
                  </span>
                ))}
              </span>
            ))}
          </h1>
          <div aria-hidden className="h-line mt-5 h-px w-32 origin-left bg-gradient-to-r from-lime to-transparent" />
          <p className="h-roles mt-4 max-w-[560px] font-mono text-[13px] uppercase leading-relaxed tracking-[0.12em] text-ink/80 md:text-[15px]">
            <span className="sr-only">
              {copy.role} · {copy.position}
            </span>
            <span aria-hidden className="h-role" data-text={copy.role}>
              {copy.role}
            </span>
            <span aria-hidden className="text-lime"> · </span>
            <span aria-hidden className="h-role" data-text={copy.position}>
              {copy.position}
            </span>
          </p>
          <p className="h-lead mt-4 max-w-[520px] text-[clamp(17px,1.6vw,20px)] text-ink/85">{t.heroLine}</p>
          <div className="h-cta mt-7 flex flex-wrap items-center gap-3">
            <a href="#projets" className="btn btn-lime">
              {t.seeProjects}
            </a>
            <a href="#contact" className="btn btn-violet">
              {t.contactMe}
            </a>
            <a href={site.cv[lang]} download className="ml-1 text-[15px] font-semibold text-ink/80 underline decoration-ink/30 underline-offset-4 hover:text-ink">
              {t.downloadCv}
            </a>
          </div>
        </div>
      </div>



    </section>
  );
}
