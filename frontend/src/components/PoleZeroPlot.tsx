import {
  CartesianGrid,
  ReferenceLine,
  ResponsiveContainer,
  Scatter,
  ScatterChart,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { ComplexPoint } from "../lib/types";
import { formatNumber } from "../lib/format";

interface PlotPoint {
  x: number;
  y: number;
  magnitude: number;
  kind: "circle" | "pole" | "zero";
}

interface ShapeProps {
  cx?: number;
  cy?: number;
  payload?: PlotPoint;
}

const CIRCLE: PlotPoint[] = Array.from({ length: 181 }, (_, index) => {
  const angle = (index / 180) * Math.PI * 2;
  return {
    x: Math.cos(angle),
    y: Math.sin(angle),
    magnitude: 1,
    kind: "circle",
  };
});

function PoleShape({ cx, cy, payload }: ShapeProps) {
  if (cx === undefined || cy === undefined || !payload) return <g />;
  const unstable = payload.magnitude >= 1;
  return (
    <g>
      <circle cx={cx} cy={cy} r={6.5} fill={unstable ? "#B91C1C" : "#1E40AF"} stroke="#ffffff" strokeWidth={1.5} />
      <circle cx={cx} cy={cy} r={2} fill="#ffffff" fillOpacity={0.85} />
    </g>
  );
}

function ZeroShape({ cx, cy }: ShapeProps) {
  if (cx === undefined || cy === undefined) return <g />;
  return <circle cx={cx} cy={cy} r={5} fill="#ffffff" stroke="#0F172A" strokeWidth={1.6} />;
}

function CircleShape() {
  return <g />;
}

function PoleTooltip({
  active,
  payload,
}: {
  active?: boolean;
  payload?: Array<{ payload?: PlotPoint }>;
}) {
  const point = payload?.[0]?.payload;
  if (!active || !point || point.kind === "circle") return null;
  return (
    <div className="border border-line bg-white px-3 py-2 text-[11px] shadow-lg">
      <p className="mb-1 font-mono text-[9px] uppercase tracking-[0.1em] text-slate-500">
        {point.kind === "pole" ? "Pole" : "Zero"}
      </p>
      <p className="mono text-ink">
        {formatNumber(point.x, 4)} {point.y >= 0 ? "+" : "−"} j{formatNumber(Math.abs(point.y), 4)}
      </p>
      <p className="mono mt-0.5 text-[10px] text-slate-500">|z| = {formatNumber(point.magnitude, 4)}</p>
    </div>
  );
}

export function PoleZeroPlot({
  poles,
  zeros,
  isStable,
}: {
  poles: ComplexPoint[];
  zeros: ComplexPoint[];
  isStable: boolean;
}) {
  const poleData: PlotPoint[] = poles.map((point) => ({
    x: point.real,
    y: point.imag,
    magnitude: point.magnitude,
    kind: "pole",
  }));
  const zeroData: PlotPoint[] = zeros.map((point) => ({
    x: point.real,
    y: point.imag,
    magnitude: point.magnitude,
    kind: "zero",
  }));

  const bounds = 1.42;
  const ticks = [-1, -0.5, 0, 0.5, 1];

  return (
    <div>
      <div className="h-[320px] w-full">
        <ResponsiveContainer width="100%" height="100%">
          <ScatterChart margin={{ top: 20, right: 24, bottom: 22, left: 6 }}>
            <CartesianGrid stroke="#e2e8f0" strokeDasharray="2 4" />
            <XAxis
              type="number"
              dataKey="x"
              domain={[-bounds, bounds]}
              ticks={ticks}
              tickFormatter={(value: number) => formatNumber(value, 1)}
              label={{
                value: "Re{z}",
                position: "insideBottomRight",
                offset: -10,
                fill: "#64748b",
                fontSize: 10,
              }}
            />
            <YAxis
              type="number"
              dataKey="y"
              domain={[-bounds, bounds]}
              ticks={ticks}
              tickFormatter={(value: number) => formatNumber(value, 1)}
              width={34}
              label={{
                value: "Im{z}",
                angle: -90,
                position: "insideLeft",
                offset: 12,
                fill: "#64748b",
                fontSize: 10,
              }}
            />
            <ReferenceLine x={0} stroke="#94a3b8" strokeWidth={0.8} />
            <ReferenceLine y={0} stroke="#94a3b8" strokeWidth={0.8} />
            <ReferenceLine
              segment={[
                { x: 0, y: 0 },
                { x: 1, y: 0 },
              ]}
              stroke={isStable ? "#15803D" : "#B91C1C"}
              strokeWidth={1.4}
              strokeDasharray="3 3"
              label={{
                value: "|z| = 1",
                position: "insideTopRight",
                fill: isStable ? "#15803D" : "#B91C1C",
                fontSize: 9,
              }}
            />
            <Scatter
              data={CIRCLE}
              fill="none"
              line={{ stroke: "#94A3B8", strokeWidth: 1.2, strokeDasharray: "3 4" }}
              shape={<CircleShape />}
              isAnimationActive={false}
              legendType="none"
            />
            <Scatter
              data={poleData}
              fill="#1E40AF"
              shape={<PoleShape />}
              isAnimationActive={false}
              name="Poles"
            />
            <Scatter
              data={zeroData}
              fill="#ffffff"
              shape={<ZeroShape />}
              isAnimationActive={false}
              name="Zeros"
            />
            <Tooltip content={<PoleTooltip />} cursor={{ strokeDasharray: "3 3" }} />
          </ScatterChart>
        </ResponsiveContainer>
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-slate-100 px-4 pt-3 font-mono text-[10px] uppercase tracking-[0.06em] text-slate-500">
        <span className="flex items-center gap-1.5">
          <span className="h-2 w-2 rounded-full bg-steel ring-1 ring-white" /> Pole
        </span>
        <span className="flex items-center gap-1.5">
          <span className="h-2 w-2 rounded-full border border-ink bg-white" /> Zero
        </span>
        <span className="flex items-center gap-1.5">
          <span className="h-px w-4 border-t border-dashed border-slate-400" /> Unit circle
        </span>
        <span className={isStable ? "ml-auto text-free" : "ml-auto text-congested"}>
          {isStable ? "Stable region" : "Outside unit disc"}
        </span>
      </div>
    </div>
  );
}
