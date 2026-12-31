import { evaluation } from "./evaluation.js";
import { agents } from "./agents.js";
import { learning } from "./learning.js";
import { viewer } from "./viewer.js";
import { history } from "./history.js";
import { sharing } from "./sharing.js";
import { proof } from "./proof.js";
import { work } from "./work.js";
import { controls } from "./controls.js";
import { inspection } from "./inspection.js";
import { events } from "./events.js";
import { conversation } from "./conversation.js";
import { workspace } from "./workspace.js";
import { shell } from "./shell.js";
import { delivery } from "./delivery.js";

export const chinese = { ...shell, ...delivery, ...workspace, ...conversation, ...events, ...inspection, ...controls, ...work, ...proof, ...sharing, ...history, ...viewer, ...learning, ...agents, ...evaluation } as const;
