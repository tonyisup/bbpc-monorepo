"use client";

import { useState } from "react";
import Image from "next/image";
import { Button } from "@/components/ui/button";
import { SCORECARD_CRITERIA } from "@/lib/scorecard";
import {
  scorecardIllustrationCaption,
  scorecardIllustrationSrc,
} from "@/lib/scorecard-illustrations";
import {
  ScoreCardActions,
  ScoreCardHeader,
  type ScoreCardProps,
} from "./ScoreCard";

const values = Array.from({ length: 10 }, (_, index) => index + 1);

export function QuickScoreCard(props: ScoreCardProps) {
  const { scores, busy, movie } = props;
  const [step, setStep] = useState(() =>
    Math.max(
      0,
      SCORECARD_CRITERIA.findIndex((c) => scores[c.key] === undefined)
    )
  );
  const [pictureValue, setPictureValue] = useState(5);
  const criterion = SCORECARD_CRITERIA[step] ?? SCORECARD_CRITERIA[0];
  async function score(value: number) {
    if (!(await props.onCommit(criterion.key, value))) return;
    for (let offset = 1; offset < SCORECARD_CRITERIA.length; offset++) {
      const index = (step + offset) % SCORECARD_CRITERIA.length;
      const next = SCORECARD_CRITERIA[index];
      if (next && scores[next.key] === undefined) {
        setStep(index);
        break;
      }
    }
  }
  return (
    <section aria-label={`Score ${movie.title}`} className="space-y-4">
      <ScoreCardHeader {...props} />
      <div aria-live="polite">
        <p className="text-xs text-muted-foreground">
          Criterion {step + 1} of {SCORECARD_CRITERIA.length}
        </p>
        <h3 className="text-xl font-bold">{criterion.label}</h3>
        <p className="text-sm">{criterion.hint}</p>
      </div>
      <div
        role="group"
        aria-label={`Score ${criterion.label} from 1 to 10`}
        className="grid grid-cols-5 gap-2"
      >
        {values.map((value) => (
          <button
            key={value}
            type="button"
            className="min-h-12 rounded-md border border-input bg-background text-lg font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:opacity-50 aria-pressed:border-primary aria-pressed:bg-primary aria-pressed:text-primary-foreground"
            aria-pressed={scores[criterion.key] === value}
            disabled={busy}
            onClick={() => void score(value)}
          >
            {value}
          </button>
        ))}
      </div>
      <div className="flex items-center gap-2">
        <Button
          type="button"
          variant="ghost"
          disabled={busy || step === 0}
          onClick={() => setStep(step - 1)}
        >
          Back
        </Button>
        <label className="text-sm">
          Edit criterion{" "}
          <select
            className="min-h-11 rounded bg-zinc-900 px-2"
            value={step}
            disabled={busy}
            onChange={(event) => setStep(Number(event.target.value))}
          >
            {SCORECARD_CRITERIA.map((item, index) => (
              <option key={item.key} value={index}>
                {item.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <details>
        <summary className="cursor-pointer py-2">Picture reference</summary>
        <label>
          Preview score{" "}
          <select
            className="min-h-11 bg-zinc-900"
            value={pictureValue}
            onChange={(event) => setPictureValue(Number(event.target.value))}
          >
            {values.map((value) => (
              <option key={value}>{value}</option>
            ))}
          </select>
        </label>
        <Image
          src={scorecardIllustrationSrc(criterion.key, pictureValue)}
          alt={scorecardIllustrationCaption(criterion.key, pictureValue)}
          width={672}
          height={496}
          unoptimized
        />
      </details>
      <ScoreCardActions {...props} />
    </section>
  );
}
