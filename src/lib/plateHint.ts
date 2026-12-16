/** The line beside "needs sheets". A cast entry is ready at two plates, and the
 *  picture is what draws the missing one. "Redraw the sheets" is the other
 *  control, and it clears both plates and draws a new pair — so the hint does
 *  not point at it. A turnaround stands in for the full body: the pipeline
 *  stages that sheet in its place. */
export function castRefHint(roles: readonly string[]): string {
  const face = roles.includes("face");
  const body = roles.includes("full_body") || roles.includes("turnaround");
  if (face && !body) return "Open the picture and generate a full body";
  if (!face && body) return "Open the picture and generate a face";
  return "Open the picture and generate a face and a full body";
}
