// The Misthos illustration: a treasury drawn as a line engraving, paying out a
// stream of coins that settles into three stacks. Flat colour blocks are laid
// over the drawing like paper cut-outs. Everything is generated SVG, so it
// scales cleanly and needs no image files.

const INK = "#1b1a17";

/** A Doric column: fluted shaft, echinus and abacus. */
function Column({ x, top, bottom, width }: { x: number; top: number; bottom: number; width: number }) {
  const flutes = 7;
  const taper = width * 0.09;
  const lines = [];
  for (let i = 0; i <= flutes; i++) {
    const t = i / flutes;
    const xTop = x + taper + (width - 2 * taper) * t;
    const xBottom = x + width * t;
    lines.push(
      <line key={i} x1={xTop} y1={top + 16} x2={xBottom} y2={bottom} strokeWidth={i === 0 || i === flutes ? 1.3 : 0.6} />,
    );
  }
  // Shadow hatching down the right-hand third of the shaft.
  const hatch = [];
  for (let y = top + 22; y < bottom - 2; y += 5) {
    const t = (y - top - 16) / (bottom - top - 16);
    const right = x + taper + (width - 2 * taper) + taper * t;
    hatch.push(<line key={y} x1={right - width * 0.3} y1={y} x2={right - 1} y2={y + 2.2} strokeWidth={0.45} />);
  }
  return (
    <g>
      {lines}
      {hatch}
      <path d={`M${x + taper - 5} ${top + 16} Q${x + width / 2} ${top + 2} ${x + width - taper + 5} ${top + 16} Z`} strokeWidth={1} />
      <rect x={x - 7} y={top - 6} width={width + 14} height={9} strokeWidth={1.1} />
    </g>
  );
}

/** A coin seen face-on: rim, beaded ring and a μ. */
function Coin({ cx, cy, r, delay }: { cx: number; cy: number; r: number; delay: number }) {
  const beads = [];
  const count = Math.max(14, Math.round(r * 1.5));
  for (let i = 0; i < count; i++) {
    const a = (i / count) * Math.PI * 2;
    beads.push(
      <circle key={i} cx={cx + Math.cos(a) * r * 0.82} cy={cy + Math.sin(a) * r * 0.82} r={0.9} fill={INK} stroke="none" />,
    );
  }
  return (
    <g className="coin" style={{ animationDelay: `${delay}s` }}>
      <circle cx={cx} cy={cy} r={r} fill="#fbf8f1" strokeWidth={1.2} />
      <circle cx={cx} cy={cy} r={r * 0.93} strokeWidth={0.5} />
      {beads}
      <circle cx={cx} cy={cy} r={r * 0.68} strokeWidth={0.45} />
      <text
        x={cx}
        y={cy + r * 0.3}
        textAnchor="middle"
        fontFamily="'Instrument Serif', Georgia, serif"
        fontStyle="italic"
        fontSize={r * 0.95}
        fill={INK}
        stroke="none"
      >
        μ
      </text>
    </g>
  );
}

/** A stack of coins seen from the side. */
function Stack({ x, base, count, width }: { x: number; base: number; count: number; width: number }) {
  const coins = [];
  const h = 9;
  for (let i = 0; i < count; i++) {
    const y = base - i * h;
    const jitter = ((i * 37) % 7) - 3;
    const ticks = [];
    for (let t = 6; t < width - 4; t += 5) {
      ticks.push(<line key={t} x1={x + jitter + t} y1={y - h + 2} x2={x + jitter + t} y2={y - 1} strokeWidth={0.4} />);
    }
    coins.push(
      <g key={i}>
        <rect x={x + jitter} y={y - h} width={width} height={h} rx={3} fill="#fbf8f1" strokeWidth={1} />
        {ticks}
      </g>,
    );
  }
  const topY = base - count * h;
  return (
    <g>
      {coins}
      <ellipse cx={x + width / 2 + (((count - 1) * 37) % 7) - 3} cy={topY} rx={width / 2} ry={5} fill="#fbf8f1" strokeWidth={1} />
    </g>
  );
}

export function Artwork({ compact = false }: { compact?: boolean }) {
  // Temple geometry.
  const left = 150;
  const colW = 40;
  const gap = 52;
  const top = 218;
  const bottom = 400;
  const columns = [0, 1, 2, 3].map((i) => left + i * (colW + gap));
  const right = columns[3]! + colW;
  const mid = (left + right) / 2;

  const triglyphs = [];
  for (let x = left - 6; x < right; x += 34) {
    triglyphs.push(
      <g key={x}>
        <rect x={x} y={176} width={16} height={24} strokeWidth={0.9} />
        <line x1={x + 5.3} y1={178} x2={x + 5.3} y2={198} strokeWidth={0.6} />
        <line x1={x + 10.6} y1={178} x2={x + 10.6} y2={198} strokeWidth={0.6} />
      </g>,
    );
  }

  const pedimentHatch = [];
  for (let i = 1; i < 22; i++) {
    const y = 160 - i * 3.2;
    const half = ((right - left + 44) / 2) * (1 - (i * 3.2) / 78);
    if (half > 6) pedimentHatch.push(<line key={i} x1={mid - half + 8} y1={y} x2={mid + half - 8} y2={y} strokeWidth={0.4} />);
  }

  const doorHatch = [];
  for (let y = 250; y < bottom; y += 4) {
    doorHatch.push(<line key={y} x1={columns[1]! + colW + 8} y1={y} x2={columns[2]! - 8} y2={y} strokeWidth={0.55} />);
  }

  // Coins streaming from the doorway to the stacks, along a gentle arc.
  const stream = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => {
    const t = i / 7;
    const x = 470 + t * 430;
    const y = 300 - Math.sin(t * Math.PI) * 120 + t * 20;
    return { x, y, r: 17 + Math.sin(t * Math.PI) * 11 };
  });
  const streamPath = stream.map((c, i) => `${i === 0 ? "M" : "L"}${c.x} ${c.y}`).join(" ");

  return (
    <svg
      className={`artwork${compact ? " compact" : ""}`}
      viewBox={compact ? "90 56 1090 388" : "60 40 1120 440"}
      preserveAspectRatio="xMidYMid meet"
      role="img"
      aria-label="Line engraving of a treasury paying out a stream of coins into three stacks"
    >
      {/* Paper cut-outs behind the drawing */}
      <rect className="block b-violet" x={left - 30} y={205} width={150} height={215} fill="#6a6cf6" opacity={0.2} />
      <rect className="block b-green" x={stream[3]!.x - 44} y={stream[3]!.y - 40} width={96} height={80} fill="#bfe8c8" />
      <rect className="block b-coral" x={1010} y={278} width={86} height={126} fill="#f3ad98" />

      <g fill="none" stroke={INK} strokeLinecap="round" strokeLinejoin="round">
        {/* Ground and steps */}
        <line x1={80} y1={424} x2={1160} y2={424} strokeWidth={1} />
        <rect x={left - 34} y={412} width={right - left + 68} height={12} strokeWidth={1.1} />
        <rect x={left - 22} y={400} width={right - left + 44} height={12} strokeWidth={1.1} />
        {/* Doorway in shadow */}
        {doorHatch}
        <rect x={columns[1]! + colW + 8} y={250} width={columns[2]! - columns[1]! - colW - 16} height={bottom - 250} strokeWidth={1} />
        {/* Columns */}
        {columns.map((x) => (
          <Column key={x} x={x} top={top} bottom={bottom} width={colW} />
        ))}
        {/* Entablature */}
        <rect x={left - 16} y={200} width={right - left + 32} height={12} strokeWidth={1.1} />
        <rect x={left - 16} y={174} width={right - left + 32} height={26} strokeWidth={1.1} />
        {triglyphs}
        <rect x={left - 22} y={164} width={right - left + 44} height={10} strokeWidth={1.1} />
        {/* Pediment */}
        <path d={`M${left - 22} 164 L${mid} 84 L${right + 22} 164 Z`} strokeWidth={1.3} />
        <path d={`M${left + 4} 158 L${mid} 96 L${right - 4} 158 Z`} strokeWidth={0.7} />
        {pedimentHatch}
        <circle cx={mid} cy={132} r={13} fill="#fbf8f1" strokeWidth={1} />
        <circle cx={mid} cy={132} r={8} strokeWidth={0.6} />
        <circle cx={mid} cy={76} r={7} strokeWidth={1} />
        {/* The stream */}
        <path className="stream-line" d={streamPath} strokeWidth={0.7} strokeDasharray="2 7" />
        {stream.map((c, i) => (
          <Coin key={i} cx={c.x} cy={c.y} r={c.r} delay={i * 0.35} />
        ))}
        {/* Three stacks: three people paid */}
        <Stack x={930} base={424} count={5} width={58} />
        <Stack x={1014} base={424} count={9} width={58} />
        <Stack x={1098} base={424} count={3} width={58} />
      </g>

      {/* Cut-outs laid over the drawing */}
      <rect className="block b-blue" x={columns[3]! - 12} y={150} width={78} height={132} fill="#2f43ff" opacity={0.82} style={{ mixBlendMode: "multiply" }} />
      <rect className="block b-red" x={1006} y={330} width={74} height={62} fill="#d8472b" opacity={0.78} style={{ mixBlendMode: "multiply" }} />
    </svg>
  );
}

/** The mark: a coin with a μ, also used as the favicon. */
export function Mark({ size = 40 }: { size?: number }) {
  return (
    <svg className="mark" width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
      <rect x="2" y="2" width="60" height="60" rx="14" fill="#1b1a17" />
      <rect x="34" y="10" width="20" height="26" fill="#2f43ff" />
      <circle cx="30" cy="34" r="19" fill="#fbf8f1" />
      <circle cx="30" cy="34" r="15.5" fill="none" stroke="#1b1a17" strokeWidth="1" strokeDasharray="1 2.6" />
      <text x="30" y="43" textAnchor="middle" fontFamily="Georgia, 'Times New Roman', serif" fontStyle="italic" fontSize="27" fill="#1b1a17">
        μ
      </text>
    </svg>
  );
}
