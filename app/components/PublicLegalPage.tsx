import type { ReactNode } from "react";

export const adoraContact = {
  messenger: "https://www.facebook.com/589433480926104/",
  instagram: "https://www.instagram.com/adora.ly/",
};

export function PublicLegalPage({ english, arabic }: { english: ReactNode; arabic: ReactNode }) {
  return (
    <main className="mx-auto w-full max-w-3xl select-text px-5 py-10 leading-relaxed sm:px-8 sm:py-16">
      <header className="mb-9 border-b border-neutral-400/40 pb-5">
        <p lang="en" dir="ltr" className="text-base font-semibold">Elzade Sale Agent · Adora</p>
        <nav aria-label="اللغة / Language" className="mt-3 flex flex-wrap gap-4 text-sm">
          <a href="#ar" lang="ar" className="underline underline-offset-4">العربية</a>
          <a href="#en" lang="en" className="underline underline-offset-4">English</a>
        </nav>
      </header>
      <article id="ar" lang="ar" dir="rtl" className="space-y-4 [&_a]:underline [&_h1]:text-3xl [&_h1]:font-bold [&_h2]:mt-7 [&_h2]:text-xl [&_h2]:font-semibold">
        {arabic}
      </article>
      <article id="en" lang="en" dir="ltr" className="mt-12 space-y-4 border-t border-neutral-400/40 pt-9 [&_a]:underline [&_h2]:mt-7 [&_h2]:text-xl [&_h2]:font-semibold">
        {english}
      </article>
    </main>
  );
}
