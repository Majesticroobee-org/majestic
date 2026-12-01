// What the pay button shows while an order is being placed — in place of a
// bare "Working…". A turning ring and the step it is on, so a shopper waiting
// a few seconds for the card checkout to open can see something is happening
// and doesn't press again or leave. Styles in src/ds/theme.css (.mr-pay-*).
import React, { useEffect, useState } from "react";

// The steps a shopper actually goes through, per way of paying. The last one
// holds until the page moves on — for a card, until Squad's checkout opens.
const STEPS = {
  card: ["Securing your order", "Reserving your items", "Opening secure checkout", "Connecting to Squad"],
  transfer: ["Securing your order", "Reserving your items", "Placing your order"],
  whatsapp: ["Securing your order", "Reserving your items", "Opening WhatsApp"],
  resume: ["Opening secure checkout", "Connecting to Squad"],
};

export const STEP_MS = 1400;

export function PayProgress({ method = "card" }) {
  const steps = STEPS[method] || STEPS.card;
  const [i, setI] = useState(0);
  useEffect(() => {
    if (i >= steps.length - 1) return undefined;
    const t = setTimeout(() => setI((n) => n + 1), STEP_MS);
    return () => clearTimeout(t);
  }, [i, steps.length]);
  return (
    <span className="mr-pay-progress" role="status" aria-live="polite">
      <span className="mr-pay-ring" aria-hidden="true" />
      {/* Keyed, so each new step slides in rather than just swapping text. */}
      <span key={i} className="mr-pay-step mr-pay-dots">{steps[i]}</span>
    </span>
  );
}

// The button itself while busy: full strength (not the faded "disabled"
// look), the passing light, and a cursor that says "wait" rather than "no".
export const busyButton = { opacity: 1, cursor: "progress" };
