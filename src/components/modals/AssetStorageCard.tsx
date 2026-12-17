// Where this machine keeps generated files.
//
// Local is the project folder. S3 is a bucket on the user's own account,
// reached with a profile name from ~/.aws/credentials — the page never sees
// the key. Saving turns the bucket on for every later generation. Copying
// what is already on disk is a separate step, with a bar, because that is
// the moment the rows are told the bytes moved.
import React, { useEffect, useState } from "react";
import { isDesktop, invokeStrict, listen } from "../../lib/desktop";
import {
  rememberStorage, syncFraction,
  type AwsProfileOption, type StoragePreview, type StorageView, type SyncProgress,
} from "../../lib/assetStorage";
import { holdUnstampedAssets, retargetAssetStorage } from "../../lib/localPlane";

const PLACES = [
  { id: "local" as const, label: "This machine", note: "each project's folder" },
  { id: "s3" as const, label: "Amazon S3", note: "a bucket on your account" },
];

function errText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e && typeof e === "object" && "message" in e) return String((e as { message: unknown }).message);
  return String(e);
}

function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  const digits = i === 0 || v >= 100 ? 0 : v >= 10 ? 1 : 2;
  return `${v.toFixed(digits)} ${units[i]}`;
}

export default function AssetStorageCard() {
  const desktop = isDesktop();
  const [view, setView] = useState<StorageView | null>(null);
  const [choice, setChoice] = useState<"local" | "s3">("local");
  const [profiles, setProfiles] = useState<AwsProfileOption[]>([]);
  const [profile, setProfile] = useState("");
  const [bucket, setBucket] = useState("");
  const [region, setRegion] = useState("");
  const [exists, setExists] = useState<boolean | null>(null);
  const [busy, setBusy] = useState<"save" | "sync" | "preview" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [progress, setProgress] = useState<SyncProgress | null>(null);
  const [confirmOff, setConfirmOff] = useState(false);

  useEffect(() => {
    if (!desktop) return;
    let dead = false;
    void (async () => {
      try {
        const stored = await invokeStrict<StorageView>("asset_storage_get");
        if (dead) return;
        setView(stored);
        setChoice(stored.mode === "s3" ? "s3" : "local");
        setProfile(stored.profile);
        setBucket(stored.bucket);
        setRegion(stored.region);
        rememberStorage(stored);
      } catch (e) {
        if (!dead) setError(errText(e));
      }
      try {
        const list = await invokeStrict<AwsProfileOption[]>("asset_storage_profiles");
        if (!dead) setProfiles(list);
      } catch (e) {
        if (!dead) setError(errText(e));
      }
    })();
    return () => { dead = true; };
  }, [desktop]);

  useEffect(() => {
    if (!desktop) return;
    let un: (() => void) | null = null;
    let dead = false;
    void listen<SyncProgress>("asset-storage://progress", (p) => {
      if (!dead) setProgress(p);
    }).then((off) => {
      if (dead) off?.();
      else un = off;
    });
    return () => { dead = true; un?.(); };
  }, [desktop]);

  const pickProfile = async (name: string) => {
    setProfile(name);
    setError(null);
    setNote(null);
    setExists(null);
    if (!name) return;
    setBusy("preview");
    try {
      const prev = await invokeStrict<StoragePreview>("asset_storage_preview", { profile: name });
      setBucket(prev.bucket);
      setRegion(prev.region);
      setExists(prev.exists);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };

  const saveS3 = async () => {
    setBusy("save");
    setError(null);
    setNote(null);
    try {
      const stored = await invokeStrict<StorageView>("asset_storage_save", {
        mode: "s3", profile, bucket: bucket.trim(), region: region.trim(),
      });
      rememberStorage(stored);
      holdUnstampedAssets();
      setView(stored);
      setChoice("s3");
      setBucket(stored.bucket);
      setRegion(stored.region);
      setExists(true);
      setNote(stored.localFiles > 0
        ? "Saved. New generations go to the bucket. Copy what is already on this machine when you are ready."
        : "Saved. New generations go to the bucket and are not kept in the project folder.");
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };

  const syncUp = async () => {
    setBusy("sync");
    setError(null);
    setNote(null);
    setProgress(null);
    try {
      const result = await invokeStrict<SyncProgress>("asset_storage_sync", { direction: "up" });
      setProgress(result);
      if (result.phase === "error") throw new Error(result.error || "the copy stopped");
      const named = view?.bucket || bucket;
      if (named) await retargetAssetStorage(named);
      const stored = await invokeStrict<StorageView>("asset_storage_get");
      setView(stored);
      rememberStorage(stored);
      setNote("Those files are in the bucket, and every asset now names it.");
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(null);
    }
  };

  const turnOff = async (download: boolean) => {
    setConfirmOff(false);
    setError(null);
    setNote(null);
    setBusy(download ? "sync" : "save");
    try {
      if (download) {
        setProgress(null);
        const result = await invokeStrict<SyncProgress>("asset_storage_sync", { direction: "down" });
        setProgress(result);
        if (result.phase === "error") throw new Error(result.error || "the copy stopped");
      }
      const stored = await invokeStrict<StorageView>("asset_storage_save", { mode: "local" });
      rememberStorage(stored);
      if (download) await retargetAssetStorage(null);
      else holdUnstampedAssets();
      setView(stored);
      setChoice("local");
      setProfile("");
      setBucket("");
      setRegion("");
      setExists(null);
      setNote(download
        ? "The files are back in each project's folder, and S3 is off."
        : "S3 is off. Files left in the bucket will not play until they are copied back.");
    } catch (e) {
      setError(errText(e));
      setChoice("s3");
    } finally {
      setBusy(null);
    }
  };

  const onPlace = (id: "local" | "s3") => {
    setError(null);
    if (id === "local" && view?.mode === "s3") {
      setChoice("local");
      setConfirmOff(true);
      return;
    }
    setConfirmOff(false);
    setChoice(id);
  };

  if (!desktop) {
    return (
      <div className="ws-card en-pref">
        <span className="ws-mlabel">ASSET STORAGE</span>
        <p className="en-pref-lead">
          Where generated files are kept is a setting of the desktop app.
        </p>
      </div>
    );
  }

  const s3On = view?.mode === "s3";
  const frac = progress ? syncFraction(progress) : 0;
  const names = profiles.some((p) => p.name === profile) || !profile
    ? profiles
    : [{ name: profile, region }, ...profiles];

  return (
    <div className="ws-card en-pref en-store" aria-busy={busy !== null}>
      <span className="ws-mlabel">ASSET STORAGE</span>
      <p className="en-pref-lead">
        Generated files stay in each project's folder, or go to an S3 bucket
        on your account. The app reads the profile you name from
        ~/.aws/credentials. The key stays in that file.
      </p>
      <div role="radiogroup" aria-label="Where assets are stored" className="en-theme">
        {PLACES.map((c) => {
          const on = choice === c.id;
          return (
            <button key={c.id} type="button" role="radio" aria-checked={on}
                    disabled={busy !== null}
                    className={on ? "on" : ""}
                    onClick={() => onPlace(c.id)}>
              <span className="en-theme-name">{c.label}</span>
              <span className="en-theme-note">{c.note}</span>
            </button>
          );
        })}
      </div>

      {confirmOff && (
        <div className="en-store-confirm">
          <p className="en-store-note">
            Turn S3 off. Files already in the bucket can be copied back into
            the project folders first. Left there, they will not play until
            they are copied back.
          </p>
          <div className="en-store-row">
            <button type="button" className="ws-btn primary" disabled={busy !== null}
                    onClick={() => void turnOff(true)}>
              Copy back, then turn off
            </button>
            <button type="button" className="ws-btn" disabled={busy !== null}
                    onClick={() => void turnOff(false)}>
              Turn off and leave them in S3
            </button>
            <button type="button" className="ws-btn" disabled={busy !== null}
                    onClick={() => { setConfirmOff(false); setChoice("s3"); }}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {choice === "s3" && !confirmOff && (
        <>
          <div className="en-store-row">
            <label className="en-field">
              AWS profile
              <select className="ws-input" value={profile} disabled={busy !== null}
                      aria-label="AWS profile"
                      onChange={(e) => void pickProfile(e.target.value)}>
                <option value="">Choose a profile</option>
                {names.map((p) => (
                  <option key={p.name} value={p.name}>
                    {p.name}{p.region ? ` · ${p.region}` : ""}
                  </option>
                ))}
              </select>
            </label>
            <label className="en-field">
              Bucket
              <input className="ws-input" value={bucket} disabled={busy !== null}
                     aria-label="S3 bucket"
                     spellCheck={false}
                     onChange={(e) => { setBucket(e.target.value); setExists(null); }} />
            </label>
          </div>
          <p className="en-store-note">
            {region ? `Region ${region}, from ~/.aws/config. ` : ""}
            {s3On && bucket.trim() === view?.bucket
              ? "New generations go to this bucket and are not kept in the project folder."
              : <>
                  {exists === true ? "This bucket already exists. " : ""}
                  {exists === false ? "This bucket will be created when you save. " : ""}
                  Saving turns the bucket on. New generations are stored there and
                  not in the project folder.
                </>}
          </p>
          <div className="en-store-row">
            <button type="button" className="ws-btn primary"
                    disabled={busy !== null || !profile || !bucket.trim() || !region.trim()}
                    onClick={() => void saveS3()}>
              {busy === "save" ? "Saving…" : "Save"}
            </button>
            {s3On && (view?.localFiles ?? 0) > 0 && (
              <button type="button" className="ws-btn" disabled={busy !== null}
                      onClick={() => void syncUp()}>
                Copy {view!.localFiles} local {view!.localFiles === 1 ? "file" : "files"} to S3
                {view!.localBytes > 0 ? ` · ${fmtBytes(view!.localBytes)}` : ""}
              </button>
            )}
          </div>
        </>
      )}

      {progress && (
        <div>
          <div className="ws-jobbar en-store-bar" role="progressbar"
               aria-valuemin={0} aria-valuemax={100}
               aria-valuenow={Math.round(frac * 100)}
               aria-label={progress.direction === "down" ? "Copying from S3" : "Copying to S3"}>
            <i style={{ width: `${Math.round(frac * 100)}%` }} />
          </div>
          <p className="en-store-note">
            {progress.phase === "error"
              ? (progress.error || "The copy stopped.")
              : progress.phase === "done"
                ? `${progress.done} of ${progress.total} · ${fmtBytes(progress.bytesDone)}`
                : `${progress.done} of ${progress.total} · ${fmtBytes(progress.bytesDone)} of ${fmtBytes(progress.bytesTotal)}${progress.current ? ` · ${progress.current}` : ""}`}
          </p>
        </div>
      )}

      {note && <p className="en-store-note">{note}</p>}
      {error && <p className="en-store-err" role="alert">{error}</p>}
    </div>
  );
}
