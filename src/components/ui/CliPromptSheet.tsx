// The note a person pastes into the Grok CLI, shown in place so they can
// read it and copy it. The text is built by `cliManualPrompt`; this only
// displays it.
import React, { useEffect, useRef } from "react";

export default function CliPromptSheet({
  text, onHide, onCopied,
}: {
  text: string;
  onHide: () => void;
  onCopied: (ok: boolean) => void;
}) {
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    box.current?.focus();
    box.current?.select();
  }, [text]);
  return (
    <div className="pr-cli">
      <div className="pr-cli-bar">
        <span>Paste this into the Grok CLI. It names the shot, the image files, and where the mp4 should be written.</span>
        <button type="button" className="ws-microbtn" onClick={() => {
          const clip = navigator.clipboard?.writeText(text);
          if (!clip) { onCopied(false); return; }
          void clip.then(() => onCopied(true), () => onCopied(false));
        }}>
          Copy
        </button>
        <button type="button" className="ws-microbtn" onClick={onHide}>Hide</button>
      </div>
      <textarea
        ref={box}
        readOnly
        className="pr-cli-text"
        value={text}
        aria-label="Prompt to paste into the Grok CLI"
      />
    </div>
  );
}
