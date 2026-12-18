// Kevyt SVG-viivakuvaaja (ei ulkoista kirjastoa, mobiilioptimointi: pieni bundle).
// viewBox-pohjainen, skaalautuu kontainerin leveyteen.
// Interaktio: hiiren osoitus tai sormella veto näyttää lähimmän pisteen
// arvon ja aikaleiman tooltipissa.

import { useRef, useState } from "react";
import { niceTicks } from "../lib/ticks";

export interface ChartPoint {
  t: number; // millisekuntia (epoch)
  v: number | null;
}

interface Props {
  points: ChartPoint[];
  color?: string;
  height?: number;
  /** Lyhyt arvomuotoilu y-akselille (esim. 12 → "12", 30 → "30 %"). */
  formatAxis: (v: number) => string;
  /** Aikaleima → akselin teksti (esim. tunti tai viikonpäivä). */
  formatTimeLabel: (t: number) => string;
  /** Tooltipin arvomuotoilu (oletus: formatAxis). */
  formatValue?: (v: number) => string;
  /** Tooltipin aikaleima, pvm + kellonaika (oletus: formatTimeLabel). */
  formatTooltipTime?: (t: number) => string;
  /** Pakota y-akselin tikit kokonaisluvuiksi (lukumäärämittarit). */
  integerAxis?: boolean;
  /**
   * Porrasviiva: arvo pysyy edellisen mittauksen korkeudella seuraavaan
   * mittaukseen asti. Lukumäärämittareille — suora viiva piirtäisi vinoja
   * välikorkeuksia, joita ei koskaan mitattu.
   */
  step?: boolean;
  /**
   * Tätä aikaleimaa myöhemmät pisteet ovat arvioita: viiva piirretään siitä
   * eteenpäin katkoviivana ja tooltipiin lisätään "(arvio)".
   */
  estimateFrom?: number;
  /** Pääsarjan nimi selitteeseen ja tooltipiin (tarpeen kun series2 annetaan). */
  label?: string;
  /** Valinnainen toinen sarja samaan kuvaajaan ja samalle y-akselille. */
  series2?: { points: ChartPoint[]; color: string; label: string };
}

type ValidPoint = { t: number; v: number };

/** Sarjan arvo hetkellä t: viimeisin mittaus ≤ t (porras), muuten ensimmäinen. */
function valueAt(pts: ValidPoint[], t: number): number | null {
  if (!pts.length) return null;
  let v = pts[0]!.v;
  for (const p of pts) {
    if (p.t > t) break;
    v = p.v;
  }
  return v;
}

const W = 320;
const PAD_L = 40;
const PAD_R = 10;
const PAD_T = 12;
const PAD_B = 22;

export function LineChart({
  points,
  color = "var(--green)",
  height = 180,
  formatAxis,
  formatTimeLabel,
  formatValue,
  formatTooltipTime,
  integerAxis = false,
  step = false,
  estimateFrom,
  label,
  series2,
}: Props) {
  const H = height;
  const svgRef = useRef<SVGSVGElement>(null);
  const [activeIdx, setActiveIdx] = useState<number | null>(null);

  const valid = points.filter((p): p is ValidPoint => p.v != null);
  if (valid.length < 2) {
    return <div className="center-msg">Ei riittävästi dataa kuvaajaan.</div>;
  }
  const valid2 = series2
    ? series2.points.filter((p): p is ValidPoint => p.v != null)
    : [];

  // Toinen sarja vaikuttaa akselin rajoihin, jotta molemmat mahtuvat.
  const ts = [...valid, ...valid2].map((p) => p.t);
  const vs = [...valid, ...valid2].map((p) => p.v);
  const tMin = Math.min(...ts);
  const tMax = Math.max(...ts);
  // Akselin ala- ja yläraja tulevat suoraan siisteistä tikeistä, jotta
  // arvot piirtyvät täsmälleen akselin lukemien kohdalle.
  const yTicks = niceTicks(Math.min(...vs), Math.max(...vs), integerAxis);
  const vMin = yTicks[0]!;
  const vMax = yTicks[yTicks.length - 1]!;

  const x = (t: number) =>
    PAD_L + ((t - tMin) / (tMax - tMin || 1)) * (W - PAD_L - PAD_R);
  const y = (v: number) =>
    PAD_T + (1 - (v - vMin) / (vMax - vMin || 1)) * (H - PAD_T - PAD_B);

  const pathOf = (pts: { t: number; v: number }[]) =>
    pts
      .map((p, i) => {
        const px = x(p.t).toFixed(1);
        const py = y(p.v).toFixed(1);
        if (i === 0) return `M${px} ${py}`;
        // Porras: vaakasuora edellisen arvon tasolla + pystyhyppy uuteen arvoon.
        if (step) {
          const prevY = y(pts[i - 1]!.v).toFixed(1);
          return prevY === py ? `L${px} ${py}` : `L${px} ${prevY} L${px} ${py}`;
        }
        return `L${px} ${py}`;
      })
      .join(" ");
  const line = pathOf(valid);
  const line2 = valid2.length >= 2 ? pathOf(valid2) : null;
  // Arvio-osuus alkaa viimeisestä varmasta pisteestä, jotta viivat liittyvät.
  const splitIdx =
    estimateFrom == null ? -1 : valid.findIndex((p) => p.t > estimateFrom);
  const solidLine = splitIdx === -1 ? line : pathOf(valid.slice(0, Math.max(splitIdx, 1)));
  const estLine = splitIdx === -1 ? null : pathOf(valid.slice(Math.max(splitIdx - 1, 0)));
  const baseY = (H - PAD_B).toFixed(1);
  const area = `${line} L${x(tMax).toFixed(1)} ${baseY} L${x(tMin).toFixed(1)} ${baseY} Z`;

  // x-akselin tekstit: 4 tasaväliä aikajanalla
  const xTicks = Array.from({ length: 5 }, (_, i) => tMin + ((tMax - tMin) * i) / 4);

  // Osoittimen sijainti → lähin datapiste (viewBox-koordinaateissa).
  function handlePointer(e: React.PointerEvent<SVGSVGElement>) {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return;
    const xv = ((e.clientX - rect.left) / rect.width) * W;
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < valid.length; i++) {
      const d = Math.abs(x(valid[i]!.t) - xv);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    setActiveIdx(best);
  }

  const active = activeIdx != null ? valid[activeIdx] ?? null : null;
  const fmtVal = formatValue ?? formatAxis;
  const fmtTime = formatTooltipTime ?? formatTimeLabel;

  // Toisen sarjan arvo kohdistimen hetkellä (sarjojen aikaleimat voivat
  // poiketa toisistaan min–max-tiivistyksen takia).
  const active2 = active && series2 ? valueAt(valid2, active.t) : null;

  // Tooltipin mitat (SVG-teksti ei rivity → arvioidaan leveys merkkimäärästä).
  let tip: {
    x: number;
    y: number;
    w: number;
    h: number;
    timeStr: string;
    valStr: string;
    valStr2: string | null;
  } | null = null;
  if (active) {
    const timeStr = fmtTime(active.t);
    const valStr =
      (series2 && label ? `${label}: ` : "") +
      fmtVal(active.v) +
      (estimateFrom != null && active.t > estimateFrom ? " (arvio)" : "");
    const valStr2 =
      series2 && active2 != null ? `${series2.label}: ${fmtVal(active2)}` : null;
    const w =
      Math.max(timeStr.length, valStr.length, valStr2?.length ?? 0) * 5.2 + 12;
    const px = x(active.t);
    const boxX = px + 8 + w > W - PAD_R ? px - 8 - w : px + 8;
    tip = { x: boxX, y: PAD_T, w, h: valStr2 ? 45 : 32, timeStr, valStr, valStr2 };
  }

  const chart = (
    <svg
      ref={svgRef}
      viewBox={`0 0 ${W} ${H}`}
      width="100%"
      height="auto"
      role="img"
      // pan-y: pystysuuntainen sivun vieritys toimii sormella, vaakaveto ohjaa kohdistinta
      style={{ display: "block", touchAction: "pan-y" }}
      onPointerMove={handlePointer}
      onPointerDown={handlePointer}
      onPointerLeave={(e) => {
        // Kosketuksella tooltip jää näkyviin napautuksen jälkeen
        if (e.pointerType !== "touch") setActiveIdx(null);
      }}
    >
      {yTicks.map((tv, i) => (
        <g key={i}>
          <line
            x1={PAD_L}
            x2={W - PAD_R}
            y1={y(tv)}
            y2={y(tv)}
            stroke="var(--border)"
            strokeWidth={0.5}
          />
          <text
            x={PAD_L - 5}
            y={y(tv) + 3}
            textAnchor="end"
            fontSize={9}
            fill="var(--text-dim)"
          >
            {formatAxis(tv)}
          </text>
        </g>
      ))}

      <path d={area} fill={color} fillOpacity={0.14} />
      <path
        d={solidLine}
        fill="none"
        stroke={color}
        strokeWidth={1.6}
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      {estLine && (
        <path
          d={estLine}
          fill="none"
          stroke={color}
          strokeWidth={1.6}
          strokeDasharray="4 3"
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
        />
      )}
      {line2 && series2 && (
        <path
          d={line2}
          fill="none"
          stroke={series2.color}
          strokeWidth={1.6}
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      )}

      {xTicks.map((tt, i) => (
        <text
          key={i}
          x={x(tt)}
          y={H - 6}
          textAnchor={i === 0 ? "start" : i === 4 ? "end" : "middle"}
          fontSize={9}
          fill="var(--text-dim)"
        >
          {formatTimeLabel(tt)}
        </text>
      ))}

      {active && tip && (
        <g pointerEvents="none">
          <line
            x1={x(active.t)}
            x2={x(active.t)}
            y1={PAD_T}
            y2={H - PAD_B}
            stroke="var(--text-dim)"
            strokeWidth={0.6}
            strokeDasharray="3 3"
          />
          <circle
            cx={x(active.t)}
            cy={y(active.v)}
            r={3.2}
            fill={color}
            stroke="var(--bg-card)"
            strokeWidth={1.4}
          />
          {series2 && active2 != null && (
            <circle
              cx={x(active.t)}
              cy={y(active2)}
              r={3.2}
              fill={series2.color}
              stroke="var(--bg-card)"
              strokeWidth={1.4}
            />
          )}
          <rect
            x={tip.x}
            y={tip.y}
            width={tip.w}
            height={tip.h}
            rx={4}
            fill="var(--bg-card)"
            stroke="var(--border)"
            strokeWidth={0.6}
          />
          <text x={tip.x + 6} y={tip.y + 12} fontSize={9} fill="var(--text-dim)">
            {tip.timeStr}
          </text>
          <text
            x={tip.x + 6}
            y={tip.y + 25}
            fontSize={10}
            fontWeight={600}
            fill="var(--text)"
          >
            {tip.valStr}
          </text>
          {tip.valStr2 && series2 && (
            <text
              x={tip.x + 6}
              y={tip.y + 38}
              fontSize={10}
              fontWeight={600}
              fill={series2.color}
            >
              {tip.valStr2}
            </text>
          )}
        </g>
      )}
    </svg>
  );

  if (!series2) return chart;
  return (
    <>
      <div className="chart-legend">
        <span>
          <i style={{ background: color }} />
          {label}
        </span>
        <span>
          <i style={{ background: series2.color }} />
          {series2.label}
        </span>
      </div>
      {chart}
    </>
  );
}
