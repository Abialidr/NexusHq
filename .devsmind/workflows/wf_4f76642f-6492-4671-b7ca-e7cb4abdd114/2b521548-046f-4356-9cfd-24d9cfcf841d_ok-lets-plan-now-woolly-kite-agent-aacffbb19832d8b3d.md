# Entry Gate Modal + 3D Scene Scaffold - Implementation Plan

## Conventions confirmed from codebase
- CSS Modules colocated per route/component (page.module.css next to page.tsx). Same pattern applies to new client components (e.g. EntryGateModal.module.css next to EntryGateModal.tsx).
- Palette: bg #f4f3ee, text #20221f, muted #66685f/#74766f/#999a91/#9a9b92, borders #d9d8d1/#c4c4bc/#deddd5, accent olive #a4a276, dark pill #252722.
- Fonts: body Arial/Helvetica; eyebrow/label text uses var(--font-geist-mono) at ~9-11px with wide letter-spacing, often uppercase; italic emphasis uses Georgia serif.
- Buttons: .primaryAction (solid dark pill, background #252722, color #f4f3ee, padding 14px 17px, radius 3px) and .modeLink (bordered pill, border 1px solid #c4c4bc, radius 3px, padding 11px 14px). Reuse these visual treatments by copying the same values into the new CSS modules (do not import page.module.css cross-component, to keep each route/component independently themeable per the existing convention).
- No existing "use client" components, no modal/dialog, no state/validation libs, no Supabase client package installed yet.

---

## PART A - Entry Gate Modal

### New dependencies
None. Use plain HTML5 form validation (required, type=email, pattern) plus a small amount of JS for the mode requirement and submit handling. Do not add zod or react-hook-form - there is exactly one form in the whole app, so a validation library is not justified yet. Revisit only if a second complex form appears later.

### New files

**src/components/entry-gate/EntryGateModal.tsx** (client component, "use client")
- Props: none - self-contained, called unconditionally from Home.
- Internal state (useState):
  - name: string, email: string
  - mode: "3D" | "2D" | null (starts null; required before submit is allowed)
  - errors: { name?: string; email?: string; mode?: string }
  - hasMounted: boolean (set true in a useEffect, used to avoid any hydration flash)
- Visibility logic: split into two independent checks, per the confirmed requirement:
  - Mode gate (3D/2D) uses sessionStorage.getItem("nexushq_mode_chosen"). If present, render null (mode already chosen this session); otherwise render the modal. This re-appears every new tab/session, even for a returning visitor.
  - Identity (name/email) uses localStorage.getItem("nexushq_visitor") instead of sessionStorage. On mount, if present, parse it and pre-fill (and effectively skip) the name/email fields - only the mode choice is still asked. If absent, both name/email fields are required as before.
  - Guard rendering until hasMounted is true so SSR output and first client render match (the modal itself still appears quickly on a genuine first visit - that is expected).
- Fields:
  - Text input "name" - required, trimmed on submit; error "Please enter your name" if empty after trim.
  - Text input "email" - type="email", required; intercept onSubmit with e.preventDefault(), then run a manual check (regex like /^\S+@\S+\.\S+$/) so a custom-styled inline error message can be shown rather than relying only on the inconsistent native validation bubble.
  - Two mode buttons rendered as button type="button", labelled "Enter in 3D" and "Explore in 2D", inside a wrapper with role="group" and aria-label="Choose your experience". Clicking sets mode and toggles an aria-pressed/active class.
  - Submit button "Continue" - disabled while name, email, or mode is missing, and the click handler also re-validates everything defensively (do not rely on disabled state alone).
- No close button, no overlay-click-to-dismiss, and no Escape handler that closes it - the modal is intentionally non-dismissable per the confirmed requirement. Still include role="dialog", aria-modal="true", aria-labelledby, and focus the Name input on mount via a ref for basic accessibility.
- On valid submit:
  1. sessionStorage.setItem("nexushq_mode_chosen", "1") - gates the modal for the rest of this browser session only.
  2. localStorage.setItem("nexushq_visitor", JSON.stringify({ name: trimmedName, email: trimmedEmail })) - persists across sessions so name/email are never asked again on this device; local personalization only, never sent to a server or API in this round.
  3. router.push(mode === "3D" ? "/3d" : "/2d") using useRouter from next/navigation.
- Rendered as a fixed, full-viewport overlay (position: fixed, inset: 0) with a centered panel matching the site aesthetic: a mono eyebrow label such as "ENTER THE PORTFOLIO", a heading in the body font, two mode pill-buttons side by side, bordered inputs using the #c4c4bc border token, and a primary submit button styled like .primaryAction.

**src/components/entry-gate/EntryGateModal.module.css**
- .overlay - position: fixed; inset: 0; background: rgba(32,34,31,.55); display: flex; align-items: center; justify-content: center; z-index: 100
- .panel - background: #f4f3ee; border: 1px solid #d9d8d1; border-radius: 4px; max-width: 460px; width: 92vw; padding: 36px 32px (same card/border tokens as .sceneCard/.modeLink)
- .eyebrow - font-family: var(--font-geist-mono); font-size: 9px; letter-spacing: .11em; color: #72746c
- .title - body font, scale similar to a smaller version of .hero h1, e.g. clamp(24px,3vw,32px), tight line-height
- .field / .label / .input - label as mono small-caps (font-family: var(--font-geist-mono); font-size: 9px; letter-spacing: .08em; color: #66685f); input as border: 1px solid #c4c4bc; border-radius: 3px; padding: 11px 12px; font-size: 13px; background: #fbfaf7; focus state border-color: #20221f
- .errorText - small warm error tone, e.g. color: #9c4a3a (a new, restrained color since no error color exists yet)
- .modeGroup - display: flex; gap: 12px; margin: 18px 0
- .modeButton - base styled like .modeLink (border: 1px solid #c4c4bc; border-radius: 3px; padding: 11px 14px; background: transparent); .modeButtonActive - styled like .primaryAction (background: #252722; color: #f4f3ee; border-color: #252722)
- .submitButton - same treatment as .primaryAction, plus :disabled { opacity: .45; cursor: not-allowed }
- Responsive: stack mode buttons on narrow screens if needed, reusing the existing max-width:560px breakpoint convention from page.module.css.

### Modified files

**src/app/page.tsx**
- Stays a server component (no "use client" needed on the page itself).
- Import EntryGateModal from "@/components/entry-gate/EntryGateModal" and render it once, e.g. as a sibling right before or inside main className={styles.page} (it is position: fixed, so placement in the tree does not matter visually). This is the first client-component boundary in the repo, but it is isolated to this one subtree - the rest of page.tsx stays server-rendered.
- No other structural changes to page.tsx.

### Notes and edge cases to call out
- Two independent storage keys, per confirmed requirement: sessionStorage for the mode gate (always re-asked each new session) and localStorage for name/email (asked once ever per browser, then pre-filled/skipped on later sessions - only the mode choice still shows).
- Because the modal is non-dismissable and covers the full viewport, mouse interaction with the rest of the page is already blocked by the overlay. For keyboard users, optionally add the inert attribute to the main wrapper while the modal is shown (React 19 supports inert directly) as a nice-to-have, not required for the first pass.
- Navigating directly to /3d or /2d by URL bypasses the gate entirely in this round. That is acceptable scope - the gate is a UX flow on the home page, not an access-control mechanism.

---

## PART B - 3D Scene Scaffold (React Three Fiber), planning and scaffolding round only

### New dependencies to add
- @react-three/fiber - the React renderer for three.js, required to build the Canvas and scene graph declaratively.
- @react-three/drei - helper library (camera control rigs, useGLTF, Html for in-scene DOM overlays, useCursor, etc.) so camera tweening and raycasting do not need to be hand-rolled.
- three - required peer dependency of both packages above; install explicitly.
- @react-three/postprocessing - requested for later bloom/vignette polish on the coffee-shop scene. Install now since it is named in scope, but it only needs to be wired up once real GLB assets exist; for this round it can be installed and left unused or added as an empty EffectComposer just to confirm the pipeline works.
- @types/three in devDependencies if the installed three version does not already ship its own types (check at install time).
- Before installing, verify @react-three/fiber peer dependency range supports React 19 (project is on react 19.3.0) - if the stable release does not yet list React 19 support, flag this as a risk and consider a compatible/beta version.

### Dummy content data shape - new file src/types/scene3d.ts

Kept separate from src/types/portfolio.ts since these are 3D-interaction-specific shapes, not general portfolio content:

- ZoneId: a union of the 9 zone keys - "about" | "skills" | "projects" | "experience" | "articles" | "hobbies" | "open-source" | "contact" | "gallery"
- ZoneHotspot: { id: ZoneId; label: string (prop name, e.g. "Barista Counter"); sectionTitle: string (e.g. "About"); position: [number, number, number]; color: string (placeholder box tint) }
- ZoneDetailContent: { id: ZoneId; heading: string; body: string; bullets?: string[]; links?: Array<{ label: string; url: string }> } - used for the 8 non-articles zones
- ArticleSummary: { id: string; title: string; excerpt: string; publishedAt: string }
- ArticleDetail extends ArticleSummary with { body: string; tags: string[] }
- ArticlesZoneContent: { id: "articles"; heading: string; list: ArticleSummary[] }
- Scene3DContent: { hotspots: ZoneHotspot[]; details: Record<Exclude<ZoneId, "articles">, ZoneDetailContent>; articles: ArticlesZoneContent; articleDetails: Record<string, ArticleDetail> }

Use the exact prop-to-section mapping given in the requirements when authoring the 9 hotspots, so a later GLB swap-in can map each ZoneId to a specific prop model one to one: Barista counter -> About, Menu board -> Skills, Newspaper -> Projects, Framed photos -> Experience, Record library -> Articles, DJ booth -> Hobbies, Cookie jar -> Open source, Business cards -> Contact, Photo wall -> Gallery.

### New dummy data file
**src/lib/content/get-scene3d-content.ts**
- export async function getScene3DContent(): Promise<Scene3DContent> - returns a hardcoded object, with the same "temporary local content, replace with a Supabase reader later" comment style used in get-portfolio-content.ts.
- Place all 9 hotspots in a rough circle or room layout (e.g. radius about 6 units around the origin, spaced by angle), write 1-2 sentences of placeholder body text for each of the 8 ZoneDetailContent entries, and author 3-4 dummy ArticleSummary/ArticleDetail entries for the articles zone.
- Keep the function async even though the data is static, so a later swap to a real fetch requires no call-site changes.

### Scene component tree - new directory src/components/scene3d/

**src/components/scene3d/Scene3DRoot.tsx** ("use client")
- Top-level client component. Props: content: Scene3DContent, passed down from the server component page after the dummy fetch (fetch happens server-side, data passed as a prop into the client tree - no API route needed).
- Renders the Canvas from fiber plus a sibling DOM overlay (Scene3DHud) positioned absolutely over it.
- Holds lifted interaction state: activeZone: ZoneId | null and activeArticleId: string | null, so both the in-scene hotspots and the HUD panel can read and set the same state.

**src/components/scene3d/Scene.tsx** ("use client", rendered inside Canvas)
- Sets up an ambientLight plus one directionalLight, a ground plane mesh, and maps content.hotspots to ZoneHotspot children. No physics or collision needed for this scaffolding round.

**src/components/scene3d/ZoneHotspot.tsx** ("use client", inside Canvas)
- Props: hotspot: ZoneHotspot, isActive: boolean, onSelect: (id: ZoneId) => void.
- Renders a mesh at hotspot.position with a boxGeometry and a meshStandardMaterial colored by hotspot.color as explicit placeholder geometry, clearly commented as a stand-in for a future GLB model.
- onClick stops propagation and calls onSelect; onPointerOver/onPointerOut use drei useCursor for a pointer cursor plus a subtle hover scale or emissive tint.
- A floating label via drei Html (billboard style, distanceFactor set) shows hotspot.label so zones remain identifiable before real models exist.

**src/components/scene3d/CameraRig.tsx** ("use client", inside Canvas)
- Recommend drei CameraControls over plain OrbitControls specifically because CameraControls has first-class programmatic fly-to-target support (setLookAt with built-in easing), which maps directly to the "click-to-focus-zone tweening" requirement and avoids hand-rolled per-frame lerping.
- Base behavior: drag-to-look (rotate enabled) and scroll-to-zoom (distance clamped to sensible room bounds).
- On activeZone change, call setLookAt toward a computed focus position offset from the selected hotspot, with the built-in transition/damping enabled. When activeZone clears, tween back to a default overview position the same way.

**src/components/scene3d/Scene3DHud.tsx** ("use client", DOM overlay, sibling of the Canvas, not inside it)
- A persistent corner nav list of all 9 zones styled as mono-label pills matching the site typography; clicking a nav item sets activeZone the same way clicking the in-scene hotspot does, giving a keyboard- and non-3D-literate-friendly path.
- A slide-in panel shown when activeZone is set:
  - For the 8 non-articles zones, render the matching ZoneDetailContent (heading, body, bullets, links).
  - For activeZone === "articles", render the list/detail pattern: show ArticlesZoneContent.list as clickable rows; clicking a row sets activeArticleId and swaps the panel to the matching ArticleDetail (title, date, tags, body) with a "back to articles" control that clears activeArticleId while keeping activeZone as "articles".
- A close or "back to overview" control that clears activeZone and activeArticleId, triggering the camera rig return-to-overview tween.
- This component can also host a simple "back to home" link, replacing the one that currently exists in the 3d page stub.

**src/components/scene3d/Scene3DHud.module.css** and **src/components/scene3d/Scene.module.css** (for Canvas wrapper sizing if needed) - colocated CSS Modules per the established convention, reusing the same palette and pill/mono-label styles introduced in Part A.

### Modified files

**src/app/3d/page.tsx**
- Becomes a server component that performs the data fetch and renders the client tree. The page itself does not need "use client" - only Scene3DRoot and its children do. Roughly: import getScene3DContent from the new lib file and Scene3DRoot from the new component, fetch content with await, and return Scene3DRoot with content as a prop.
- Remove the current stub markup (inline-styled heading, paragraph, back link) - the HUD now carries the "back to home" affordance.

**package.json**
- Add @react-three/fiber, @react-three/drei, @react-three/postprocessing, and three to dependencies; add @types/three to devDependencies only if needed.

### Explicitly out of scope this round (confirmed)
- Real GLB asset sourcing and swap-in (a later round).
- Supabase wiring for either the gate modal name/email capture or the 3D zone content (a later round - get-scene3d-content.ts should carry the same "replace with Supabase reader later" comment used in get-portfolio-content.ts).
- Tuning @react-three/postprocessing effects beyond confirming the dependency installs and the pipeline can mount cleanly.
- The 2D destination page content (the existing stub is sufficient for this round).

---

## Suggested implementation order and milestones

1. Part A first (small, self-contained, no new dependencies, immediately shippable):
   - Add EntryGateModal.module.css
   - Add EntryGateModal.tsx
   - Wire it into src/app/page.tsx
   - Manual test: a fresh session shows the modal, both modes route correctly, validation blocks an empty or malformed email, revisiting within the same tab session does not re-show the modal, and a new tab/incognito session does show it again.

2. Part B dependency and types groundwork:
   - Install @react-three/fiber, @react-three/drei, @react-three/postprocessing, three (and @types/three if needed) - confirm React 19 compatibility before committing to versions.
   - Add src/types/scene3d.ts
   - Add src/lib/content/get-scene3d-content.ts with all 9 zones of dummy data plus 3-4 dummy articles.

3. Part B minimal scene to prove the pipeline:
   - Build Scene3DRoot.tsx and Scene.tsx with just the Canvas, lighting, ground plane, and the 9 placeholder boxes rendering, no interaction yet - confirm the "use client" boundary sits at Scene3DRoot and the Canvas mounts cleanly without SSR hydration issues.
   - Add CameraRig.tsx with basic drag-to-look and scroll-to-zoom via CameraControls.

4. Part B interaction layer:
   - Add ZoneHotspot.tsx with click and hover handling wired to the lifted activeZone state in Scene3DRoot.
   - Extend CameraRig.tsx with click-to-focus tweening via setLookAt.
   - Add Scene3DHud.tsx and its CSS Module: the nav list, the detail panel, and the articles list-to-detail sub-pattern.

5. Part B final wiring and cleanup:
   - Replace the src/app/3d/page.tsx stub with the server fetch plus Scene3DRoot render.
   - Confirm the HUD back-to-home control fully replaces the old inline back link.
   - Manual test: all 9 zones are clickable from both the 3D scene and the HUD nav list, the articles zone list-to-detail-to-back flow works, camera overview/focus/return tweening works, and there are no console errors from SSR versus client-only Canvas mismatches.
