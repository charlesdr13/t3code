import { ownerPairingCommand } from "@t3tools/shared/j5/pairingCommand";
import { T, Var } from "gt-react";

import { CLI_COMMAND } from "../../branding";

export function HostedPairingGuidance() {
  const command = `${CLI_COMMAND} pair`;
  const personCommand = ownerPairingCommand(command);
  const emailCommand = `${command} --email "<your account email>"`;
  return (
    <div className="mb-3 space-y-2">
      <p>
        <T>
          First time using J5 Code? Open the link printed by <Var>{CLI_COMMAND}</Var> on your
          computer and enter your name when prompted, or use the desktop app.
        </T>
      </p>
      <p>
        <T>
          To connect this browser, run{" "}
          <span className="inline-block max-w-full whitespace-normal [overflow-wrap:anywhere]">
            <Var>{personCommand}</Var>
          </span>{" "}
          in a terminal on that computer, using the name you entered. If you use J5 Connect, run{" "}
          <span className="inline-block max-w-full whitespace-normal [overflow-wrap:anywhere]">
            <Var>{emailCommand}</Var>
          </span>{" "}
          with your sign-in email instead.
        </T>
      </p>
      <p>
        <T>
          Choose Add pairing link below, then Add environment. Paste the printed Pairing URL into
          Host.
        </T>
      </p>
    </div>
  );
}
