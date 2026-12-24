import { ProposedFeatures, createConnection } from "vscode-languageserver/node";
import { startServer } from "./server";

// The transport comes from the command line: --stdio, --node-ipc, ...
startServer(createConnection(ProposedFeatures.all));
