import { ownerPairingCommand } from "@t3tools/shared/j5/pairingCommand";

export const withFirstOwnerPairingGuidance = (pairCommand: string, serviceStatusCommand: string) =>
  `First time using J5 Code? Open the latest Pairing URL from this computer's service log and enter your name when prompted, or use the desktop app. The log path is printed when the service is installed or shown by \`${serviceStatusCommand}\`. For a foreground server, use the Pairing URL printed in its terminal.\nTo connect another device, use the name you entered. Run \`${ownerPairingCommand(pairCommand)}\` in a terminal on this computer. If you use J5 Connect, run \`${pairCommand} --email "<your account email>"\` with your sign-in email instead.\nOpen the printed Pairing URL on your other device.`;
