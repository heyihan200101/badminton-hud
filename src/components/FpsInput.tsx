import { useState } from 'react';

interface Props {
  value: number;
  disabled: boolean;
  onCommit: (fps: number) => void;
}

/**
 * Changing the fps moves every key to a new frame number, so only a finished value may be applied
 * (Enter or leaving the field). Applying each keystroke would squeeze the whole track through
 * 3 fps while typing "30" and destroy most of its keys.
 */
export function FpsInput({ value, disabled, onCommit }: Props) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    const v = Number(draft);
    if (draft !== null && v >= 1 && v <= 240 && v !== value) onCommit(v);
    setDraft(null);
  };
  return (
    <input
      type="number"
      step={0.01}
      min={1}
      max={240}
      value={draft ?? value}
      disabled={disabled}
      data-testid="fps"
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
      }}
    />
  );
}
