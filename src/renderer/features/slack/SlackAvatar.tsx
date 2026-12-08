import { memo, useState, type ReactElement } from 'react';

export function profileInitial(label: string): string {
  const trimmed = label.trim();
  if (!trimmed) {
    return 'S';
  }
  return Array.from(trimmed)[0]?.toUpperCase() ?? 'S';
}

export interface SlackAvatarProps {
  readonly name: string;
  readonly avatarUrl?: string | null;
  readonly sizeClass?: string;
  readonly radiusClass?: string;
}

export const SlackAvatar = memo(function SlackAvatar({
  name,
  avatarUrl,
  sizeClass = 'h-7 w-7 text-[11px]',
  radiusClass = 'rounded-lg',
}: SlackAvatarProps): ReactElement {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const cleanUrl = avatarUrl?.trim() ?? '';

  if (cleanUrl && failedUrl !== cleanUrl) {
    return (
      <img
        src={cleanUrl}
        alt={name}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onError={() => setFailedUrl(cleanUrl)}
        className={`${sizeClass} ${radiusClass} shrink-0 border border-[var(--sf-border)] bg-sf-recessed object-cover shadow-sm`}
      />
    );
  }

  return (
    <span
      aria-hidden="true"
      className={`${sizeClass} ${radiusClass} inline-flex shrink-0 items-center justify-center border border-[var(--sf-border)] bg-sf-elevated font-semibold text-sf-text`}
    >
      {profileInitial(name)}
    </span>
  );
});
