const RINGS = [
  { size: 520, opacity: 0.3 },
  { size: 640, opacity: 0.2 },
  { size: 760, opacity: 0.12 },
];

/** The faint grid and rings behind the sign-in card, as on kinhin's site. Its parent clips it. */
export function OrbitBackdrop() {
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 -z-10">
      <div className="absolute inset-0 bg-[linear-gradient(var(--brand-line-soft)_1px,transparent_1px),linear-gradient(90deg,var(--brand-line-soft)_1px,transparent_1px)] bg-size-[56px_56px] opacity-50" />
      {RINGS.map(({ size, opacity }) => (
        <span
          key={size}
          className="absolute top-1/2 left-1/2 -translate-1/2 rounded-full border border-brand"
          style={{ width: size, height: size, opacity }}
        />
      ))}
    </div>
  );
}
