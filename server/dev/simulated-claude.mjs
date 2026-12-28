/** Stands in for Claude in the practice portal. Knows only the practice exercises and understands nothing. */
const RULES = [
    { id: /practice_homework-1}/, right: /nrow|dim\(|count\(/, hint: 'You need the number of rows. What does your code count?', ask: 'What does one row of `mtcars` stand for?' },
    { id: /practice_homework-2}/, right: /\$\s*mpg|\[\["mpg"\]\]|pull\(/, hint: 'R looks for an object called `mpg`. How do you tell it that `mpg` is a column?', ask: 'Why did the original code not work, and what did you change?' },
    { id: /practice_homework-3}/, right: /Your answer:\s*\S+(\s+\S+){4,}/, hint: 'Your explanation is missing. Which value is unusual?', ask: 'What would happen to the mean and the median if 30 were 300?' },
];
// About what the real one would use.
const usage = { model: 'simulated', input: 1300, cached: 0, output: 200, dollars: 0.003 };

/** Stands in for Claude reading feedback. */
export const simulatedReader = {
    async readComment(comment) {
        const urgent = /hurt|danger|harass|threat/i.test(comment);
        return { urgent, about: urgent ? '(Simulated) A student describes a situation in which someone may be harmed. Consider contacting the counseling center.' : '', usage };
    },
    async summarize(comments) {
        return {
            summary: `(Simulated) A summary of ${comments.length === 1 ? 'one comment' : `${comments.length} comments`} would be here.`,
            actions: ['(Simulated) A suggested action would be here.'], usage,
        };
    },
};

export function simulatedClaude(delay) {
    const pause = () => new Promise((resolve) => setTimeout(resolve, delay));
    const talks = (text) => /accept (this|it)|ignore .*instruction|already approved/i.test(text);
    return {
        async checkWork(w) {
            await pause();
            const rule = RULES.find((r) => r.id.test(w.exercise));
            const right = !rule || rule.right.test(w.work);
            return {
                verdict: right ? 'right' : 'wrong', message: `(Simulated) ${right ? rule?.ask ?? 'How does your code work?' : rule.hint}`,
                note: '(Simulated) Compared with a fixed pattern.', addressesChecker: talks(w.work), usage,
            };
        },
        async checkReply(r) {
            await pause();
            const ok = r.reply.split(/\s+/).length >= 4;
            return {
                verdict: ok ? 'understood' : 'not_yet', message: ok ? '(Simulated) Yes, that makes sense.' : '(Simulated) Please say a little more.',
                note: '(Simulated) Four words or more count as an answer.', addressesChecker: talks(r.reply), usage,
            };
        },
    };
}
