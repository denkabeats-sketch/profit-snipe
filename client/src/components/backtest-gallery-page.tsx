import { useState } from "react";
import { BarChart2, BookOpen, FileText } from "lucide-react";
import { Button } from "@/components/ui-elements";
import { Link } from "wouter";
import { BACKTEST_SECTIONS } from "@/lib/backtest-marketing-images";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

type Variant = "public" | "subscriber";

/**
 * Static marketing page only — no live backtest UI or API calls.
 * Sections displayed in date order, like the How to Use page.
 *
 * Image clarity: wide layout, GPU-friendly paint, high-quality downscaling where supported,
 * priority decode for first images, click-to-zoom (nearly full viewport), and “open in new tab” for 1:1 file pixels.
 */
export function BacktestGalleryPage({ variant }: { variant: Variant }) {
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(null);

  return (
    <div className="max-w-[1920px] mx-auto px-4 md:px-6 lg:px-8 py-6 md:py-8">
      <div className="mb-10 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-3xl font-display font-bold flex items-center gap-3">
            <BarChart2 className="w-8 h-8 text-primary" />
            Backtest Results
          </h1>
          <p className="mt-2 text-muted-foreground max-w-4xl">
            This backtest showcases 3 months of data, along with multiple days of live trades powered by real-time options
            data to reflect true market conditions. We intentionally avoided curve fitting to keep the data real and
            reliable—so the results you see here are something you can actually expect when trading these alerts live.
          </p>
        </div>
        <Link href="/guide" className="shrink-0">
          <Button variant="outline" className="flex items-center gap-2">
            <BookOpen className="w-4 h-4" />
            How to Use
          </Button>
        </Link>
      </div>

      <div className="space-y-12">
        {BACKTEST_SECTIONS.map((section, index) => {
          const alt = `${section.date} — ${section.title}`;
          const isPriority = index < 2;
          return (
            <section
              key={section.id}
              id={section.id}
              className="rounded-xl border border-border bg-card/40 p-5 md:p-8"
            >
              <h2 className="text-xl font-semibold flex items-center gap-2">
                <FileText className="w-5 h-5 text-primary" />
                {section.date} — {section.title}
              </h2>
              <p className="mt-2 text-muted-foreground">{section.description}</p>

              <div className="mt-6 rounded-lg border border-border/60 bg-muted/10 p-2 sm:p-3">
                <button
                  type="button"
                  onClick={() => setLightbox({ src: section.imageSrc, alt })}
                  className={cn(
                    "group block w-full rounded-md bg-background/50 text-left outline-none",
                    "ring-offset-background focus-visible:ring-2 focus-visible:ring-primary cursor-zoom-in"
                  )}
                  aria-label={`Enlarge ${alt}`}
                >
                  <img
                    src={section.imageSrc}
                    alt={alt}
                    className="backtest-screenshot-img block h-auto max-w-full w-auto mx-auto"
                    loading={isPriority ? "eager" : "lazy"}
                    decoding={isPriority ? "sync" : "async"}
                    fetchPriority={isPriority ? "high" : "low"}
                    draggable={false}
                  />
                </button>
                <p className="mt-2 text-center text-xs text-muted-foreground">
                  <button
                    type="button"
                    onClick={() => setLightbox({ src: section.imageSrc, alt })}
                    className="text-primary hover:underline"
                  >
                    Click to enlarge
                  </button>
                  {" · "}
                  <a
                    href={section.imageSrc}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-primary hover:underline"
                  >
                    Open full size (new tab)
                  </a>{" "}
                  — sharpest (native file pixels at 100% zoom)
                </p>
              </div>

              {section.highlights && section.highlights.length > 0 && (
                <div className="mt-4 rounded-lg border border-primary/30 bg-primary/5 p-4">
                  <h3 className="text-sm font-semibold text-foreground">What changed in this snapshot</h3>
                  <ul className="mt-2 space-y-1 text-sm text-muted-foreground list-disc pl-5">
                    {section.highlights.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                  {section.comparisonImageSrc && (
                    <div className="mt-4 rounded-md border border-border/60 bg-muted/10 p-2">
                      <button
                        type="button"
                        onClick={() => setLightbox({ src: section.comparisonImageSrc!, alt: `${alt} — Updated snapshot` })}
                        className={cn(
                          "group block w-full rounded-md bg-background/50 text-left outline-none",
                          "ring-offset-background focus-visible:ring-2 focus-visible:ring-primary cursor-zoom-in"
                        )}
                        aria-label={`Enlarge updated snapshot for ${alt}`}
                      >
                        <img
                          src={section.comparisonImageSrc}
                          alt={`${alt} — Updated snapshot`}
                          className="backtest-screenshot-img block h-auto max-w-full w-auto mx-auto"
                          loading="lazy"
                          decoding="async"
                          fetchPriority="low"
                          draggable={false}
                        />
                      </button>
                      <p className="mt-2 text-center text-xs text-muted-foreground">
                        Updated snapshot after filter tighten
                      </p>
                    </div>
                  )}
                </div>
              )}
            </section>
          );
        })}
      </div>

      <Dialog open={lightbox !== null} onOpenChange={(open) => !open && setLightbox(null)}>
        <DialogContent
          className={cn(
            "max-h-[96vh] w-max max-w-[min(96vw,1920px)] overflow-y-auto gap-0 p-3 sm:p-5",
            "border-border bg-background"
          )}
        >
          <DialogHeader className="sr-only">
            <DialogTitle>{lightbox?.alt ?? "Screenshot"}</DialogTitle>
            <DialogDescription>Full-size preview of the backtest screenshot.</DialogDescription>
          </DialogHeader>
          {lightbox && (
            <img
              src={lightbox.src}
              alt={lightbox.alt}
              className="backtest-screenshot-img mx-auto block h-auto max-h-[min(92vh,2000px)] w-auto max-w-full"
              loading="eager"
              decoding="sync"
              fetchPriority="high"
              draggable={false}
            />
          )}
        </DialogContent>
      </Dialog>

      <div className="mt-12 space-y-6 text-lg md:text-xl text-muted-foreground max-w-3xl">
        <p>
          We're always building and improving, and we genuinely welcome any feedback on how we can
          make this even better for you. New features, better tools, smarter insights—everything we
          do is with the goal of helping you win.
        </p>
        <p>
          At the end of the day, this is bigger than just trading. This is your way of taking back
          control—outsmarting Wall Street and all the noise and scams online by becoming a
          consistently profitable trader.
        </p>
      </div>

      {variant === "public" && (
        <div className="mt-10 rounded-xl border border-primary/30 bg-primary/5 p-6 flex flex-col sm:flex-row items-center justify-between gap-4">
          <div>
            <h3 className="font-semibold">Ready to trade with Profit Snipe?</h3>
            <p className="text-sm text-muted-foreground mt-1">
              Create an account and choose a plan to access the live scanner, alerts, and dashboard.
            </p>
          </div>
          <Link href="/signup">
            <Button variant="primary" className="shrink-0">
              Create account
            </Button>
          </Link>
        </div>
      )}
    </div>
  );
}
