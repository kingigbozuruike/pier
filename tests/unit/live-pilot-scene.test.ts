import { expect, it } from "vitest";
import { pilotScene } from "../../src/server/live-pilot/brief";

/**
 * What the screen shows, as a rule rather than as a branch order.
 *
 * Only a notice takes the screen away from an approved project: it is the one state with buttons, and
 * the decision is the person's. A message that is being read, has failed or was held is a line above
 * the project, because a message Pier cannot read must never hide the work it already did.
 */
it("lets only a notice stand in place of an approved project", () => {
  expect(pilotScene({ notice: true, message: null, project: true })).toEqual({ kind: "notice", line: null });
  expect(pilotScene({ notice: true, message: "failed", project: true })).toEqual({ kind: "notice", line: null });
  expect(pilotScene({ notice: true, message: null, project: false })).toEqual({ kind: "notice", line: null });
});

it("draws a newer message as one line above the project", () => {
  for (const message of ["reading", "failed", "held"] as const) {
    expect(pilotScene({ notice: false, message, project: true })).toEqual({ kind: "project", line: message });
  }
  expect(pilotScene({ notice: false, message: null, project: true })).toEqual({ kind: "project", line: null });
});

it("gives a message the whole screen only while there is no project", () => {
  for (const message of ["reading", "failed", "held"] as const) {
    expect(pilotScene({ notice: false, message, project: false })).toEqual({ kind: message, line: null });
  }
  expect(pilotScene({ notice: false, message: null, project: false })).toEqual({ kind: "waiting", line: null });
});
