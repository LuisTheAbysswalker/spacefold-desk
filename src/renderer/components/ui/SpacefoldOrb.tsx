import { memo, useEffect, useId, useRef, useState, type ReactElement } from 'react';
import { assertNever } from '../../lib/exhaustive';
import {
  SPACEFOLD_ORB_FRAG_SHADER,
  subscribeOrbRender,
  type OrbRenderConfig,
  type OrbSubscription,
} from '../../lib/orb-renderer';
import { useIsDarkTheme, usePrefersReducedMotion } from '../../lib/theme';
import type { StatusTone } from './StatusPill';

export { SPACEFOLD_ORB_FRAG_SHADER };

export interface SpacefoldOrbProps {
  readonly size?: number;
  readonly ambient?: boolean;
  readonly armed?: boolean;
  readonly tone?: StatusTone;
  readonly inverted?: boolean;
  readonly className?: string;
}

function toneTextClass(tone: StatusTone | undefined): string {
  if (!tone || tone === 'neutral') {
    return '';
  }
  switch (tone) {
    case 'emerald':
      return 'text-sf-emerald';
    case 'amber':
      return 'text-sf-amber';
    case 'crimson':
      return 'text-sf-crimson';
    default:
      return assertNever(tone, 'Unhandled StatusTone');
  }
}

/**
 * Razor-sharp monochrome micro-vector tilted-ring wormhole SVG fallback.
 * Used only when `size < 12` or when WebGL2 is unavailable (e.g. headless test environments).
 */
function MicroWormholeSvg({
  size,
  ambient,
  tone,
  inverted,
  className = '',
}: {
  readonly size: number;
  readonly ambient: boolean;
  readonly tone?: StatusTone;
  readonly inverted: boolean;
  readonly className?: string;
}): ReactElement {
  const gradId = useId();
  const spinClass = ambient ? 'sf-orb-spin-ambient' : 'sf-orb-spin-loading';
  const counterClass = ambient ? 'sf-orb-counter-ambient' : 'sf-orb-counter-loading';

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 48 48"
      fill="none"
      aria-hidden="true"
      data-orb-mode="svg"
      data-orb-ambient={ambient ? 'true' : 'false'}
      className={`shrink-0 ${toneTextClass(tone)} ${className}`.trim()}
    >
      <defs>
        <linearGradient id={gradId} x1="6" y1="6" x2="42" y2="42" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="currentColor" stopOpacity="0.10" />
          <stop offset="52%" stopColor="currentColor" stopOpacity="0.95" />
          <stop offset="100%" stopColor="currentColor" stopOpacity="0.18" />
        </linearGradient>
      </defs>

      {/* Subtle calibration outer track */}
      <circle
        cx="24"
        cy="24"
        r="19.5"
        stroke="currentColor"
        strokeOpacity="0.16"
        strokeWidth="2.1"
      />

      {/* Primary luminous sweep vortex arc */}
      <g className={spinClass}>
        <path
          d="M 24 4.5 A 19.5 19.5 0 0 1 43.2 21.2"
          stroke={`url(#${gradId})`}
          strokeWidth="2.8"
          strokeLinecap="round"
        />
        <path
          d="M 24 43.5 A 19.5 19.5 0 0 1 6.2 31.8"
          stroke="currentColor"
          strokeOpacity="0.52"
          strokeWidth="2.2"
          strokeLinecap="round"
        />
        <circle cx="43.2" cy="21.2" r="2.2" fill="currentColor" />
      </g>

      {/* Counter-rotating tilted miniature Gargantua accretion blade */}
      <g transform="rotate(-22 24 24)">
        <g className={counterClass}>
          <ellipse
            cx="24"
            cy="24"
            rx="17.5"
            ry="6.6"
            stroke="currentColor"
            strokeOpacity="0.82"
            strokeWidth="2.0"
            strokeDasharray="34 12 18 14"
          />
        </g>
      </g>

      {/* Central singularity event horizon */}
      <circle
        cx="24"
        cy="24"
        r="7.4"
        fill={inverted ? 'none' : 'var(--sf-bg)'}
        stroke="currentColor"
        strokeOpacity="0.92"
        strokeWidth="2.1"
      />
      <circle
        cx="24"
        cy="24"
        r="2.4"
        fill="currentColor"
        fillOpacity="0.88"
        className="sf-orb-pulse"
      />
    </svg>
  );
}

/**
 * Unified Spacefold 3D wormhole orb aligned 1:1 with mobile `SpacefoldSpinner`:
 * - Uses a single shared offscreen WebGL2 renderer (`spacefold_orb.frag`) for every `size >= 12`
 *   (buttons, status pills, inline loaders, brand emblems, and full-card loaders) so unlimited
 *   concurrent orbs consume only one WebGL2 context app-wide with zero compile stutter.
 * - `ambient: false` (default): energetic 2.2s vortex for all loading states across the app
 * - `ambient: true`: calm 9s slow-orbit brand emblem in sidebar & settings
 * - `size < 12` or missing WebGL2 context: crisp micro-vector tilted-ring SVG fallback
 */
export const SpacefoldOrb = memo(function SpacefoldOrb({
  size = 32,
  ambient = false,
  armed = false,
  tone,
  inverted = false,
  className = '',
}: SpacefoldOrbProps): ReactElement {
  const isDark = useIsDarkTheme();
  const reducedMotion = usePrefersReducedMotion();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const subscriptionRef = useRef<OrbSubscription | null>(null);
  const [webglFailed, setWebglFailed] = useState<boolean>(false);

  const effectiveDark = inverted ? !isDark : isDark;
  const useSvg = size < 12 || webglFailed;

  const latestConfig: OrbRenderConfig = {
    size,
    ambient,
    armed,
    effectiveDark,
    tone,
    reducedMotion,
  };
  const configRef = useRef<OrbRenderConfig>(latestConfig);
  configRef.current = latestConfig;

  useEffect(() => {
    if (useSvg) {
      return undefined;
    }
    const canvas = canvasRef.current;
    if (!canvas) {
      return undefined;
    }

    const subscription = subscribeOrbRender(canvas, configRef.current, () => {
      setWebglFailed(true);
    });
    if (!subscription) {
      setWebglFailed(true);
      return undefined;
    }

    subscriptionRef.current = subscription;
    return () => {
      subscriptionRef.current = null;
      subscription.unsubscribe();
    };
  }, [useSvg]);

  useEffect(() => {
    subscriptionRef.current?.update({
      size,
      ambient,
      armed,
      effectiveDark,
      tone,
      reducedMotion,
    });
  }, [size, ambient, armed, effectiveDark, tone, reducedMotion]);

  if (useSvg) {
    return (
      <MicroWormholeSvg
        size={size}
        ambient={ambient}
        tone={tone}
        inverted={inverted}
        className={className}
      />
    );
  }

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      data-orb-mode="webgl2"
      data-orb-ambient={ambient ? 'true' : 'false'}
      data-orb-armed={armed ? 'true' : 'false'}
      style={{ width: `${size}px`, height: `${size}px` }}
      className={`block shrink-0 ${className}`.trim()}
    />
  );
});
