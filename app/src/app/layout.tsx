import type { Metadata, Viewport } from "next";
import { DM_Mono } from "next/font/google";
import localFont from "next/font/local";
import "./globals.css";
import { Providers } from "./providers";
import { Toaster } from "sonner";

/** Molpha's sans (Fixel, SIL OFL), served from the repo. */
const fixel = localFont({
  src: [
    { path: "../fonts/FixelText-Regular.woff2", weight: "400", style: "normal" },
    { path: "../fonts/FixelText-Medium.woff2", weight: "500", style: "normal" },
    { path: "../fonts/FixelText-SemiBold.woff2", weight: "600", style: "normal" },
  ],
  variable: "--font-fixel",
  display: "swap",
});

const dmMono = DM_Mono({
  subsets: ["latin"],
  weight: ["400", "500"],
  variable: "--font-dm-mono",
  display: "swap",
});

export const metadata: Metadata = {
  title: "Molpha Resolver — pm-AMM markets settled by Molpha",
  description:
    "Prediction markets on pm-AMM whose outcome is a Molpha-signed data point, checked on chain by the resolver program.",
  openGraph: {
    title: "Molpha Resolver — pm-AMM markets settled by Molpha",
    description:
      "Prediction markets on pm-AMM whose outcome is a Molpha-signed data point, checked on chain by the resolver program.",
    type: "website",
  },
  // app/favicon.ico is added by Next; these are Molpha's SVG and touch icons.
  icons: { icon: [{ url: "/brand/icon.svg", type: "image/svg+xml" }], apple: "/brand/apple-touch-icon.png" },
};

export const viewport: Viewport = { themeColor: "#080e05" };

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className={`${fixel.variable} ${dmMono.variable} h-full antialiased`}
    >
      <body className="min-h-full flex flex-col">
        <Providers>{children}</Providers>
        <Toaster
          theme="dark"
          position="bottom-right"
          toastOptions={{
            style: {
              background: "var(--surface)",
              border: "1px solid var(--line)",
              color: "var(--text)",
              fontFamily: "var(--font-sans)",
            },
          }}
        />
      </body>
    </html>
  );
}
