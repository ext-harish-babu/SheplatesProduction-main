import { LegalPage } from "@/components/legal-page";

export const metadata = { title: "Privacy Policy" };

export default function PrivacyPage() {
  return <LegalPage title="Sheplates Privacy Policy" version="Version 0.9" file="/docs/sheplates-privacy-policy-v0.9.txt" />;
}
