import handover from "./handover.js";
import tasks from "./tasks.js";
import questions from "./questions.js";
import policies from "./policies.js";
export default async function routes(app) {
    await handover(app);
    await tasks(app);
    await questions(app);
    await policies(app);
}
