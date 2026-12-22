/**
 * SVG/DOM fallback for the Sentinel Core when WebGL is unavailable.
 *
 * Preserves the visual topology (three source nodes converging on the core)
 * and clearly identifies that the 3D renderer is unavailable. The scene is a
 * static, decorative fallback: it exposes no controls, because the unavailable
 * notice covers it and the Governance Command Center presents the real
 * governance data in text. Never implies verification was successful simply
 * because this fallback is displayed.
 */
import type { NodeId } from '../three/SentinelCore';

const NODE_POSITIONS: Record<NodeId, { cx: number; cy: number; color: string; label: string; subtitle: string }> = {
  confluence: { cx: 120, cy: 100, color: '#9B8CFF', label: 'NODE A · CONFLUENCE', subtitle: 'Architecture Authority' },
  jira: { cx: 360, cy: 80, color: '#72E4F3', label: 'NODE B · JIRA', subtitle: 'Change Authorization' },
  bitbucket: { cx: 120, cy: 300, color: '#EDF1F7', label: 'NODE C · BITBUCKET', subtitle: 'PR Enforcement Context' },
};

export function SentinelFallback(): JSX.Element {
  return (
    <div className="relative flex-1 min-h-[400px] bg-surface border border-outline rounded surface-machined overflow-hidden flex flex-col">
      {/* WebGL unavailable notice */}
      <div className="absolute inset-0 z-10 flex items-center justify-center bg-canvas/90 backdrop-blur-sm pointer-events-none">
        <div className="bg-surface border border-outline rounded-lg p-gutter-xl shadow-lg">
          <div className="flex items-start gap-gutter-md">
            <div className="w-8 h-8 rounded-full bg-pending flex-shrink-0">
              <span className="text-[10px] text-on-pending font-mono font-bold leading-none flex items-center justify-center">
                !
              </span>
            </div>
            <div className="flex flex-col">
              <h3 className="font-headline text-headline-sm text-text-primary">3D Renderer Unavailable</h3>
              <p className="font-body text-body-sm text-text-secondary mt-1">
                WebGL 2 context could not be initialized. Displaying SVG fallback.
              </p>
              <p className="font-mono text-mono-xs text-pending mt-2">
                NO PRODUCTION VERIFICATION PERFORMED — fallback display only.
              </p>
            </div>
          </div>
        </div>
      </div>

      {/* SVG fallback scene */}
      <svg
        className="w-full h-full flex-1"
        viewBox="0 0 480 400"
        aria-hidden="true"
        focusable="false"
      >
        <defs>
          <marker id="arrowhead" markerWidth="10" markerHeight="7" refX="0" refY="3.5" orient="auto">
            <polygon points="0 0, 10 3.5, 0 7" fill="#3DDC97" />
          </marker>
          <linearGradient id="grad-confluence" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#9B8CFF" stopOpacity="0.9" />
            <stop offset="100%" stopColor="#2E158C" stopOpacity="0.6" />
          </linearGradient>
          <linearGradient id="grad-jira" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#72E4F3" stopOpacity="0.9" />
            <stop offset="100%" stopColor="#00363C" stopOpacity="0.6" />
          </linearGradient>
          <linearGradient id="grad-bitbucket" x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="#EDF1F7" stopOpacity="0.9" />
            <stop offset="100%" stopColor="#1D2432" stopOpacity="0.6" />
          </linearGradient>
        </defs>

        {/* Connection paths (incoming to core) */}
        <path d="M 120 100 L 180 130 L 220 180 L 240 200" fill="none" stroke="#9B8CFF" strokeWidth="2" strokeOpacity="0.4" />
        <path d="M 360 80 L 360 160" fill="none" stroke="#72E4F3" strokeWidth="2" strokeOpacity="0.4" />
        <path d="M 120 300 L 180 270 L 220 250 L 240 234" fill="none" stroke="#72E4F3" strokeWidth="2" strokeOpacity="0.4" />

        {/* Outgoing decision path */}
        <path d="M 240 200 L 380 200" fill="none" stroke="#3DDC97" strokeWidth="2.5" strokeOpacity="0.5" marker-end="url(#arrowhead)" />

        {/* Central core */}
        <circle cx="240" cy="200" r="28" fill="none" stroke="#9B8CFF" strokeWidth="2" opacity="0.3" />
        <circle cx="240" cy="200" r="20" fill="none" stroke="#72E4F3" strokeWidth="1.5" opacity="0.4" />
        <circle cx="240" cy="200" r="12" fill="#111722" stroke="#2C3649" strokeWidth="1" />
        <circle cx="240" cy="200" r="5" fill="#72E4F3" />
        <circle cx="240" cy="200" r="2.5" fill="#EDF1F7" />

        {/* Core label */}
        <text x="240" cy="250" textAnchor="middle" fill="#EDF1F7" fontFamily="'Titillium Web', sans-serif" fontSize="13" fontWeight="600" letterSpacing="1.6">
          SENTINEL CORE
        </text>
        <text x="240" cy="264" textAnchor="middle" fill="#8491A3" fontFamily="'Source Code Pro', monospace" fontSize="10">
          DETERMINISTIC POLICY EVALUATION
        </text>

        {/* Enforcement terminal — no verdict is exposed to this UI, so none is drawn. */}
        <rect x="380" y="160" width="90" height="80" rx="6" fill="#171E2B" stroke="#2C3649" strokeWidth="1" />
        <text x="394" cy="182" fill="#8491A3" fontFamily="'Source Code Pro', monospace" fontSize="10" letterSpacing="0.8">ENFORCEMENT</text>
        <circle cx="396" cy="208" r="4" fill="#F2B65D" />
        <text x="410" cy="214" fill="#F2B65D" fontFamily="'Titillium Web', sans-serif" fontSize="11" fontWeight="700">NOT EXPOSED</text>
        <text x="394" cy="230" fill="#8491A3" fontFamily="'Source Code Pro', monospace" fontSize="10">UI FALLBACK</text>

        {/* Source nodes */}
        {Object.entries(NODE_POSITIONS).map(([id, node]) => (
          <g key={id} transform={`translate(${node.cx}, ${node.cy})`}>
              {/* Node geometry */}
              {id === 'confluence' && (
                <polygon points="0,-25 22,-12 0,1 -22,-12" fill="url(#grad-confluence)" stroke="#9B8CFF" strokeWidth="1.5" opacity="0.9" />
              )}
              {id === 'jira' && (
                <rect x="-22" y="-22" width="44" height="44" rx="4" fill="url(#grad-jira)" stroke="#72E4F3" strokeWidth="1.5" opacity="0.9" />
              )}
              {id === 'bitbucket' && (
                <polygon points="0,-26 22,13 -22,13" fill="url(#grad-bitbucket)" stroke="#EDF1F7" strokeWidth="1.5" opacity="0.9" />
              )}

              {/* Label panel */}
              <rect x="-85" y="40" width="170" height="56" rx="6" fill="#171E2B" stroke={node.color} strokeWidth="1.5" strokeOpacity="0.6" />
              <text x="-75" cy="60" fill={node.color} fontFamily="'Source Code Pro', monospace" fontSize="9.5" fontWeight="600" letterSpacing="0.8">
                {node.label}
              </text>
              <text x="-75" cy="76" fill="#EDF1F7" fontFamily="'Ubuntu Sans', sans-serif" fontSize="12" fontWeight="500">
                {node.subtitle}
              </text>

              {/* Connector line to core */}
              <line x1="0" y1="-30" x2="0" y2="-50" stroke="#72E4F3" strokeWidth="1" strokeOpacity="0.7" />
              <circle cx="0" cy="-30" r="2" fill="#72E4F3" />
              <circle cx="0" cy="-50" r="2" fill={node.color === '#EDF1F7' ? '#9B8CFF' : '#72E4F3'} />
          </g>
        ))}
      </svg>
    </div>
  );
}
