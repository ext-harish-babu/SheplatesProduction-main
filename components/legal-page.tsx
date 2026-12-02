"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Wordmark } from "@/components/brand";

/** A plain, readable page for a legal text kept as a file in /public/docs (Terms & Conditions, Privacy Policy). */
export function LegalPage({ title, version, file }: { title: string; version: string; file: string }) {
  const [text, setText] = useState("");
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    fetch(file)
      .then((response) => { if (!response.ok) throw new Error("missing"); return response.text(); })
      .then((body) => { if (active) setText(body); })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [file]);
  return <main className="mx-auto min-h-screen max-w-3xl bg-white px-5 py-8 sm:px-8">
    <div className="mb-6 flex items-center justify-between gap-3">
      <Link href="/" aria-label="Back to Sheplates"><Wordmark height={30} /></Link>
      <Link href="/" className="text-sm font-bold text-[#155F65] hover:underline">Back to Sheplates</Link>
    </div>
    <h1 className="text-2xl font-black text-[#155F65]">{title}</h1>
    <p className="mb-6 mt-1 text-xs text-stone-500">{version}</p>
    {failed ? <p className="text-sm text-red-700">This document could not be loaded. Please try again, or write to support@sheplates.com.</p>
      : <div data-testid="legal-text" className="whitespace-pre-wrap break-words text-sm leading-7 text-[#2F3C3F]">{text || "Loading…"}</div>}
  </main>;
}
