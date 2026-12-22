import type { ReactElement } from 'react';
import { assertNever } from '../../lib/exhaustive';

export type CosmicGlyph =
  | 'wormholeLink'
  | 'astrolabe'
  | 'quantumKey'
  | 'orbitalSync'
  | 'constellationMore'
  | 'stylusEdit'
  | 'holoCopy'
  | 'portalDisplay'
  | 'cosmicTerminal'
  | 'stellarVault'
  | 'warpTunnel'
  | 'pulsarOps'
  | 'deviceMac'
  | 'deviceDesktop'
  | 'deviceMobile'
  | 'deviceServer'
  | 'deviceCluster'
  | 'antigravity'
  | 'eclipseTheme'
  | 'moonPhase'
  | 'sunNova'
  | 'broadcastScreen'
  | 'slackInbox'
  | 'daemonShield'
  | 'paperSend'
  | 'snoozeClock'
  | 'checkMark'
  | 'closeX'
  | 'externalLink'
  | 'plus'
  | 'minus'
  | 'trash'
  | 'warning'
  | 'search'
  | 'sidebarToggle'
  | 'addReaction'
  | 'sparkle'
  | 'clipboard'
  | 'fileUpload'
  | 'agentIm'
  | 'maintenanceBoard'
  | 'keyVault';

export interface CosmicIconProps {
  readonly glyph: CosmicGlyph;
  readonly size?: number;
  readonly className?: string;
  readonly title?: string;
}

const PRIMARY_STROKE = 1.55;
const GUIDE_STROKE = 1.1;
const GUIDE_OPACITY = 0.42;

function star4Path(cx: number, cy: number, arm: number): string {
  const w = arm * 0.24;
  return [
    `M ${cx} ${cy - arm}`,
    `Q ${cx + w} ${cy - w} ${cx + arm} ${cy}`,
    `Q ${cx + w} ${cy + w} ${cx} ${cy + arm}`,
    `Q ${cx - w} ${cy + w} ${cx - arm} ${cy}`,
    `Q ${cx - w} ${cy - w} ${cx} ${cy - arm}`,
    'Z',
  ].join(' ');
}

function settingsGearPath(): string {
  // Precision 6-tooth sculpted rounded gear centered at (12, 12) on 24x24 viewBox
  // (matches Flutter SpacefoldGlyph.astrolabe pixel-for-pixel)
  const cx = 12;
  const cy = 12;
  const rOut = 9.45;
  const rIn = 6.95;
  const teeth = 6;
  const pts: string[] = [];

  for (let i = 0; i < teeth; i += 1) {
    const base = (i * Math.PI * 2) / teeth - Math.PI / 2;
    const nextBase = (((i + 1) % teeth) * Math.PI * 2) / teeth - Math.PI / 2;
    const a1 = base - 0.27; // tooth rising shoulder
    const a2 = base - 0.14; // tooth leading crown
    const a3 = base + 0.14; // tooth trailing crown
    const a4 = base + 0.27; // tooth falling shoulder
    const aNext1 = nextBase - 0.27; // next tooth rising shoulder

    const p1x = cx + Math.cos(a1) * rIn;
    const p1y = cy + Math.sin(a1) * rIn;
    const p2x = cx + Math.cos(a2) * rOut;
    const p2y = cy + Math.sin(a2) * rOut;
    const p3x = cx + Math.cos(a3) * rOut;
    const p3y = cy + Math.sin(a3) * rOut;
    const p4x = cx + Math.cos(a4) * rIn;
    const p4y = cy + Math.sin(a4) * rIn;
    const pn1x = cx + Math.cos(aNext1) * rIn;
    const pn1y = cy + Math.sin(aNext1) * rIn;

    const tipCtrlX = cx + Math.cos(base) * (rOut + 0.42);
    const tipCtrlY = cy + Math.sin(base) * (rOut + 0.42);

    if (i === 0) {
      pts.push(`M ${p1x.toFixed(2)} ${p1y.toFixed(2)}`);
    }
    pts.push(`L ${p2x.toFixed(2)} ${p2y.toFixed(2)}`);
    pts.push(`Q ${tipCtrlX.toFixed(2)} ${tipCtrlY.toFixed(2)} ${p3x.toFixed(2)} ${p3y.toFixed(2)}`);
    pts.push(`L ${p4x.toFixed(2)} ${p4y.toFixed(2)}`);
    pts.push(`A ${rIn.toFixed(2)} ${rIn.toFixed(2)} 0 0 1 ${pn1x.toFixed(2)} ${pn1y.toFixed(2)}`);
  }
  pts.push('Z');
  return pts.join(' ');
}

const SETTINGS_GEAR_PATH = settingsGearPath();

function renderGlyph(glyph: CosmicGlyph): ReactElement {
  switch (glyph) {
    case 'wormholeLink':
      return (
        <>
          <g transform="translate(12 12) rotate(-42)">
            <line
              x1="-4.5"
              y1="0"
              x2="4.5"
              y2="0"
              strokeWidth={GUIDE_STROKE}
              strokeOpacity={GUIDE_OPACITY}
            />
            <rect x="-9.5" y="-4" width="8.7" height="8" rx="4" />
            <rect x="0.8" y="-4" width="8.7" height="8" rx="4" />
          </g>
          <path d={star4Path(12, 12, 2.2)} fill="currentColor" stroke="none" />
          <circle cx="18.6" cy="5.4" r="1.05" fill="currentColor" stroke="none" />
        </>
      );

    case 'astrolabe':
      return (
        <>
          <path d={SETTINGS_GEAR_PATH} />
          <circle cx="12" cy="12" r="3.05" />
          <circle
            cx="12"
            cy="12"
            r="5.15"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={0.28}
          />
        </>
      );

    case 'quantumKey':
      return (
        <>
          <path
            d="M 5.4 17.8 A 6.2 6.2 0 0 1 5.4 6.2"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
          <polygon points="7.6,7.6 11.6,12 7.6,16.4 3.6,12" />
          <circle cx="7.6" cy="12" r="1.15" fill="currentColor" stroke="none" />
          <line x1="11.6" y1="12" x2="20.6" y2="12" />
          <line x1="16.6" y1="12" x2="16.6" y2="15.2" />
          <line x1="19.6" y1="12" x2="19.6" y2="14.6" />
        </>
      );

    case 'orbitalSync':
      return (
        <>
          <path d="M 6.2 7.1 A 7.6 7.6 0 0 1 19.3 10.0" />
          <polyline points="19.6,6.4 19.3,10.0 15.8,9.3" />
          <path d="M 17.8 16.9 A 7.6 7.6 0 0 1 4.7 14.0" />
          <polyline points="4.4,17.6 4.7,14.0 8.2,14.7" />
        </>
      );

    case 'constellationMore':
      return (
        <>
          <line
            x1="12"
            y1="6.2"
            x2="12"
            y2="17.8"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
          <circle
            cx="12"
            cy="12"
            r="3.1"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
          <circle cx="12" cy="5.6" r="1.35" fill="currentColor" stroke="none" />
          <circle cx="12" cy="12" r="1.45" fill="currentColor" stroke="none" />
          <circle cx="12" cy="18.4" r="1.35" fill="currentColor" stroke="none" />
        </>
      );

    case 'stylusEdit':
      return (
        <>
          <polygon points="15.6,4.6 19.4,8.4 9.2,18.6 4.8,19.2 5.4,14.8" />
          <line
            x1="13.6"
            y1="6.6"
            x2="17.4"
            y2="10.4"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
          <line
            x1="13.2"
            y1="19.4"
            x2="19.8"
            y2="19.4"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
          <path d={star4Path(18.6, 15.2, 1.6)} fill="currentColor" stroke="none" />
        </>
      );

    case 'holoCopy':
      return (
        <>
          <path
            d="M 5.6 14.8 L 5.6 6.4 Q 5.6 4.6 7.4 4.6 L 15.2 4.6"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
          <rect x="8.4" y="7.6" width="10.6" height="11.6" rx="2.4" />
          <circle cx="13.7" cy="13.4" r="1.15" fill="currentColor" stroke="none" />
        </>
      );

    case 'portalDisplay':
      return (
        <>
          <rect x="2.8" y="4.2" width="18.4" height="12.2" rx="2.8" />
          <line x1="8.6" y1="19.6" x2="15.4" y2="19.6" />
          <line
            x1="12"
            y1="16.4"
            x2="12"
            y2="19.6"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
          <ellipse
            cx="12"
            cy="10.3"
            rx="5.4"
            ry="2.0"
            transform="rotate(-20 12 10.3)"
            strokeWidth="1.3"
          />
          <circle cx="12" cy="10.3" r="1.9" fill="currentColor" fillOpacity="0.18" strokeWidth="1.3" />
          <circle cx="17.4" cy="7.3" r="0.9" fill="currentColor" stroke="none" />
        </>
      );

    case 'cosmicTerminal':
      return (
        <>
          <rect x="3" y="4.4" width="18" height="15.2" rx="3" />
          <line
            x1="5.8"
            y1="8"
            x2="15.2"
            y2="8"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
          <path d={star4Path(17.8, 7.8, 1.65)} fill="currentColor" stroke="none" />
          <polyline points="6.8,11.4 10,13.8 6.8,16.2" />
          <line x1="11.8" y1="16.2" x2="16.6" y2="16.2" />
        </>
      );

    case 'stellarVault':
      return (
        <>
          <path d="M 3.2 7.4 Q 3.2 5.4 5.2 5.4 L 9.2 5.4 L 11.2 7.6 L 18.8 7.6 Q 20.8 7.6 20.8 9.6 L 20.8 17.2 Q 20.8 19.2 18.8 19.2 L 5.2 19.2 Q 3.2 19.2 3.2 17.2 Z" />
          <line
            x1="6.2"
            y1="12.2"
            x2="15.2"
            y2="12.2"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
          <line
            x1="6.2"
            y1="15.2"
            x2="11.6"
            y2="15.2"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
          <path d={star4Path(17.2, 14.4, 1.8)} fill="currentColor" stroke="none" />
        </>
      );

    case 'warpTunnel':
      return (
        <>
          <circle cx="12" cy="12" r="5.6" />
          <ellipse
            cx="12"
            cy="12"
            rx="2.6"
            ry="5.6"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
          <ellipse
            cx="12"
            cy="12"
            rx="9.8"
            ry="3.3"
            transform="rotate(-24 12 12)"
            strokeWidth="1.35"
          />
          <circle cx="20.4" cy="8.2" r="1.3" fill="currentColor" stroke="none" />
        </>
      );

    case 'pulsarOps':
      return (
        <>
          <path
            d="M 19.2 7.4 A 8.6 8.6 0 0 1 12 20.6"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
          <path
            d="M 4.8 16.6 A 8.6 8.6 0 0 1 12 3.4"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
          <polygon points="13.2,4.6 7.4,12.8 11.8,12.8 10.8,19.4 16.6,11.2 12.2,11.2" />
          <path d={star4Path(18.6, 6.0, 1.7)} fill="currentColor" stroke="none" />
        </>
      );

    case 'deviceMac':
      return (
        <>
          <rect x="4" y="5" width="16" height="10.8" rx="2.2" />
          <line x1="2.2" y1="18.6" x2="21.8" y2="18.6" />
          <path
            d="M 7.5 11.6 A 4.8 2.7 0 0 1 16.5 11.6"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
          <path d={star4Path(12, 10.4, 1.7)} fill="currentColor" stroke="none" />
        </>
      );

    case 'deviceDesktop':
      return (
        <>
          <rect x="3.2" y="4.4" width="17.6" height="11.4" rx="2.4" />
          <line x1="12" y1="15.8" x2="12" y2="19.2" />
          <line x1="8" y1="19.2" x2="16" y2="19.2" />
          <circle
            cx="12"
            cy="10.1"
            r="3"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
          <circle cx="12" cy="10.1" r="1.1" fill="currentColor" stroke="none" />
        </>
      );

    case 'deviceMobile':
      return (
        <>
          <rect x="7" y="3.2" width="10" height="17.6" rx="2.6" />
          <line
            x1="10.2"
            y1="18"
            x2="13.8"
            y2="18"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
          <path d={star4Path(12, 10.4, 1.8)} fill="currentColor" stroke="none" />
          <path
            d="M 19.2 5.4 A 3.6 3.6 0 0 1 19.8 10.2"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
        </>
      );

    case 'deviceServer':
      return (
        <>
          <rect x="3.6" y="4.8" width="16.8" height="5.8" rx="2" />
          <rect x="3.6" y="13.4" width="16.8" height="5.8" rx="2" />
          <circle cx="7.2" cy="7.7" r="1.1" fill="currentColor" stroke="none" />
          <line
            x1="10.6"
            y1="7.7"
            x2="17"
            y2="7.7"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
          <circle cx="7.2" cy="16.3" r="1.1" fill="currentColor" stroke="none" />
          <line
            x1="10.6"
            y1="16.3"
            x2="17"
            y2="16.3"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
        </>
      );

    case 'eclipseTheme':
      return (
        <>
          <circle cx="12" cy="12" r="7.8" />
          <path d="M 12 4.2 A 7.8 7.8 0 0 1 12 19.8 Z" fill="currentColor" stroke="none" />
        </>
      );

    case 'moonPhase':
      return (
        <>
          <path d="M 10.2 4.9 A 7.3 7.3 0 1 0 19.1 13.8 A 6.4 6.4 0 0 1 10.2 4.9 Z" />
          <path d={star4Path(17.5, 6.6, 1.85)} fill="currentColor" stroke="none" />
        </>
      );

    case 'sunNova':
      return (
        <>
          <circle cx="12" cy="12" r="4.1" />
          <line x1="12" y1="3" x2="12" y2="5.1" />
          <line x1="12" y1="18.9" x2="12" y2="21" />
          <line x1="3" y1="12" x2="5.1" y2="12" />
          <line x1="18.9" y1="12" x2="21" y2="12" />
          <line x1="5.6" y1="5.6" x2="7.1" y2="7.1" />
          <line x1="16.9" y1="16.9" x2="18.4" y2="18.4" />
          <line x1="18.4" y1="5.6" x2="16.9" y2="7.1" />
          <line x1="7.1" y1="16.9" x2="5.6" y2="18.4" />
        </>
      );

    case 'broadcastScreen':
      return (
        <>
          <rect x="4" y="7.6" width="9.4" height="12" rx="2.2" />
          <circle cx="8.7" cy="13.6" r="1.25" fill="currentColor" stroke="none" />
          <path d="M 13.5 6.4 A 5 5 0 0 1 17 12.8" />
          <path
            d="M 14.2 3.2 A 8.4 8.4 0 0 1 20.2 13.8"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
          <circle cx="19.6" cy="6.6" r="1.05" fill="currentColor" stroke="none" />
        </>
      );

    case 'slackInbox':
      // Authentic 4-quadrant monochrome Slack '#' octothorpe silhouette (90° symmetric)
      return (
        <>
          {[0, 90, 180, 270].map((angle) => (
            <g key={angle} transform={`rotate(${angle} 12 12)`}>
              {/* Rounded capsule bar */}
              <rect x="13.0" y="3.0" width="2.9" height="7.3" rx="1.45" />
              {/* Corner speech-bubble teardrop pointing inward toward center */}
              <path d="M 18.0 8.55 A 1.45 1.45 0 1 1 19.45 10.0 L 18.0 10.0 Z" />
            </g>
          ))}
        </>
      );

    case 'daemonShield':
      return (
        <>
          <path d="M 12 3.2 L 19.2 6.2 L 19.2 11.8 C 19.2 16.4 16.2 19.4 12 21 C 7.8 19.4 4.8 16.4 4.8 11.8 L 4.8 6.2 Z" />
          <circle
            cx="12"
            cy="11.6"
            r="3.8"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
          <path d={star4Path(12, 11.6, 2.0)} fill="currentColor" stroke="none" />
        </>
      );

    case 'paperSend':
      return (
        <path
          d="M 3.2 4.6 L 20.8 12.0 L 3.2 19.4 L 6.0 13.15 L 13.8 12.0 L 6.0 10.85 Z"
          fill="currentColor"
          stroke="none"
        />
      );

    case 'snoozeClock':
      return (
        <>
          <circle cx="12" cy="12.6" r="7.4" />
          <polyline points="12,8.4 12,12.6 15.2,14.4" />
          <path
            d="M 5.4 4.6 L 8.2 3.2 M 18.6 4.6 L 15.8 3.2"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
          <path d={star4Path(18.8, 6.2, 1.45)} fill="currentColor" stroke="none" />
        </>
      );

    case 'checkMark':
      return (
        <>
          <circle
            cx="12"
            cy="12"
            r="8.4"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
          <polyline points="7.8,12.2 10.8,15.2 16.4,9.2" />
        </>
      );

    case 'closeX':
      return (
        <>
          <line x1="6.4" y1="6.4" x2="17.6" y2="17.6" />
          <line x1="17.6" y1="6.4" x2="6.4" y2="17.6" />
        </>
      );

    case 'externalLink':
      return (
        <>
          <path d="M 14.4 4.6 L 19.4 4.6 L 19.4 9.6" />
          <line x1="11.2" y1="12.8" x2="19.2" y2="4.8" />
          <path
            d="M 18.6 13.8 L 18.6 17.6 Q 18.6 19.4 16.8 19.4 L 6.4 19.4 Q 4.6 19.4 4.6 17.6 L 4.6 7.2 Q 4.6 5.4 6.4 5.4 L 10.2 5.4"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
        </>
      );

    case 'plus':
      return (
        <>
          <line x1="12" y1="5.2" x2="12" y2="18.8" />
          <line x1="5.2" y1="12" x2="18.8" y2="12" />
        </>
      );

    case 'minus':
      return <line x1="5.2" y1="12" x2="18.8" y2="12" />;

    case 'trash':
      return (
        <>
          <line x1="4.6" y1="7" x2="19.4" y2="7" />
          <path d="M 9.2 7 L 9.8 4.6 L 14.2 4.6 L 14.8 7" />
          <path d="M 6.6 7 L 7.4 18.8 Q 7.5 19.8 8.6 19.8 L 15.4 19.8 Q 16.5 19.8 16.6 18.8 L 17.4 7" />
          <line
            x1="10.2"
            y1="10.6"
            x2="10.2"
            y2="16.2"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
          <line
            x1="13.8"
            y1="10.6"
            x2="13.8"
            y2="16.2"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
        </>
      );

    case 'warning':
      return (
        <>
          <path d="M 12 3.8 L 20.4 18.8 Q 20.8 19.6 19.9 19.6 L 4.1 19.6 Q 3.2 19.6 3.6 18.8 Z" />
          <line x1="12" y1="9.4" x2="12" y2="14" />
          <circle cx="12" cy="16.8" r="1.05" fill="currentColor" stroke="none" />
        </>
      );

    case 'search':
      return (
        <>
          <circle cx="10.6" cy="10.6" r="6.2" />
          <line x1="15.2" y1="15.2" x2="19.8" y2="19.8" />
          <path d={star4Path(10.6, 10.6, 1.5)} fill="currentColor" stroke="none" opacity={GUIDE_OPACITY} />
        </>
      );

    case 'sidebarToggle':
      return (
        <>
          <rect x="3.2" y="4.2" width="17.6" height="15.6" rx="3" />
          <line x1="9" y1="4.6" x2="9" y2="19.4" />
          <line
            x1="5.4"
            y1="8.6"
            x2="6.9"
            y2="8.6"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={0.7}
          />
          <line
            x1="5.4"
            y1="11.8"
            x2="6.9"
            y2="11.8"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={0.5}
          />
        </>
      );

    case 'addReaction':
      return (
        <>
          <path d="M 12.2 4.85 A 7.8 7.8 0 1 0 18.95 11.8" />
          <circle cx="8.5" cy="11.3" r="1.0" fill="currentColor" stroke="none" />
          <circle cx="13.9" cy="11.3" r="1.0" fill="currentColor" stroke="none" />
          <path d="M 8.2 14.6 Q 11.2 17.3 14.2 14.6" />
          <line x1="18.2" y1="3.2" x2="18.2" y2="8.4" />
          <line x1="15.6" y1="5.8" x2="20.8" y2="5.8" />
        </>
      );

    case 'sparkle':
      return <path d={star4Path(12, 12, 8.6)} fill="currentColor" stroke="none" />;

    case 'clipboard':
      return (
        <>
          <rect x="8.2" y="3.2" width="7.6" height="3.2" rx="1.4" />
          <path d="M 8.2 4.8 L 6.6 4.8 Q 4.8 4.8 4.8 6.6 L 4.8 18.8 Q 4.8 20.6 6.6 20.6 L 17.4 20.6 Q 19.2 20.6 19.2 18.8 L 19.2 6.6 Q 19.2 4.8 17.4 4.8 L 15.8 4.8" />
          <line
            x1="8.4"
            y1="11.2"
            x2="15.6"
            y2="11.2"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
          <line
            x1="8.4"
            y1="15.2"
            x2="13.4"
            y2="15.2"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
        </>
      );

    case 'fileUpload':
      return (
        <>
          <path d="M 4.4 14.8 L 4.4 17.8 Q 4.4 19.8 6.4 19.8 L 17.6 19.8 Q 19.6 19.8 19.6 17.8 L 19.6 14.8" />
          <line x1="12" y1="15.4" x2="12" y2="5.2" />
          <polyline points="8.2,8.8 12,5.0 15.8,8.8" />
        </>
      );

    case 'deviceCluster':
      return (
        <>
          {/* 1:1 twin of Flutter SpacefoldGlyph.deviceCluster: unified desktop display + handheld device */}
          <path d="M 11.9 14.8 L 4.8 14.8 A 2.2 2.2 0 0 1 2.6 12.6 L 2.6 6.4 A 2.2 2.2 0 0 1 4.8 4.2 L 16.4 4.2 A 2.2 2.2 0 0 1 18.6 6.4 L 18.6 7.4" />
          <line
            x1="10.2"
            y1="14.8"
            x2="10.2"
            y2="18.4"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={0.5}
          />
          <line x1="7.2" y1="18.4" x2="12.2" y2="18.4" />
          <line
            x1="5.4"
            y1="7.6"
            x2="11.6"
            y2="7.6"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={0.36}
          />
          <rect x="14.4" y="9.4" width="7.0" height="10.6" rx="1.85" />
          <line
            x1="17.0"
            y1="17.7"
            x2="18.8"
            y2="17.7"
            strokeWidth={1.25}
            strokeOpacity={0.65}
          />
        </>
      );

    case 'antigravity':
      return (
        <path
          d="M 12 3.95 C 14.7 3.95, 16.0 6.55, 17.05 11.5 C 17.95 15.55, 19.05 17.65, 20.45 19.1 C 21.0 19.65, 20.6 20.15, 19.85 20.15 C 18.65 20.15, 17.2 18.7, 15.95 16.6 C 14.75 14.55, 13.7 12.6, 12 12.6 C 10.3 12.6, 9.25 14.55, 8.05 16.6 C 6.8 18.7, 5.35 20.15, 4.15 20.15 C 3.4 20.15, 3.0 19.65, 3.55 19.1 C 4.95 17.65, 6.05 15.55, 6.95 11.5 C 8.0 6.55, 9.3 3.95, 12 3.95 Z"
          fill="currentColor"
          fillOpacity={0.16}
        />
      );

    case 'agentIm':
      return (
        <>
          <path d="M 13.4 4.2 L 6.4 4.2 Q 3.6 4.2 3.6 7.0 L 3.6 14.4 Q 3.6 17.2 6.4 17.2 L 7.4 17.2 L 7.4 20.2 L 11.4 17.2 L 17.6 17.2 Q 20.4 17.2 20.4 14.4 L 20.4 11.2" />
          <line
            x1="7.4"
            y1="9.4"
            x2="13.8"
            y2="9.4"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
          <line
            x1="7.4"
            y1="12.8"
            x2="15.8"
            y2="12.8"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
          <path d={star4Path(18.2, 6.0, 2.75)} fill="currentColor" stroke="none" />
        </>
      );

    case 'maintenanceBoard':
      return (
        <>
          <rect x="3.2" y="4.2" width="17.6" height="15.6" rx="2.8" />
          <line
            x1="12.4"
            y1="4.5"
            x2="12.4"
            y2="19.5"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
          <line x1="6.0" y1="9.0" x2="9.8" y2="9.0" />
          <line
            x1="6.0"
            y1="12.4"
            x2="9.8"
            y2="12.4"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={0.72}
          />
          <line
            x1="6.0"
            y1="15.6"
            x2="8.8"
            y2="15.6"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
          <polyline points="14.6,9.4 15.8,10.6 18.2,8.0" />
          <line
            x1="14.8"
            y1="14.6"
            x2="18.0"
            y2="14.6"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={0.68}
          />
        </>
      );

    case 'keyVault':
      return (
        <>
          <rect x="4.2" y="3.8" width="15.6" height="16.4" rx="3.2" />
          <circle
            cx="12"
            cy="11.2"
            r="4.6"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={GUIDE_OPACITY}
          />
          <circle cx="12" cy="10.3" r="1.65" />
          <line x1="12" y1="12.0" x2="12" y2="15.2" />
          <line
            x1="4.2"
            y1="8.2"
            x2="6.0"
            y2="8.2"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={0.65}
          />
          <line
            x1="4.2"
            y1="15.8"
            x2="6.0"
            y2="15.8"
            strokeWidth={GUIDE_STROKE}
            strokeOpacity={0.65}
          />
        </>
      );

    default:
      return assertNever(glyph, 'Unhandled CosmicGlyph');
  }
}

export function CosmicIcon({ glyph, size = 18, className, title }: CosmicIconProps): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={PRIMARY_STROKE}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden={title ? undefined : true}
      role={title ? 'img' : undefined}
      className={className}
    >
      {title ? <title>{title}</title> : null}
      {renderGlyph(glyph)}
    </svg>
  );
}
