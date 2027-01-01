/** Like `setTimeout`, but its time can stand still. */
export class TimeLimit {
    private timer: NodeJS.Timeout | undefined;
    private startedAt = 0;
    private over = false;
    /** Waits that hold the time still; they can overlap */
    private pauses = 0;

    constructor(
        private onReached: () => void,
        private millisLeft: number,
    ) {
        this.start();
    }

    private start(): void {
        this.startedAt = Date.now();
        this.timer = setTimeout(() => {
            this.over = true;
            this.onReached();
        }, this.millisLeft);
    }

    /** The time until `wait` resolves doesn't count. */
    async pauseDuring(wait: Promise<void>): Promise<void> {
        if (this.over) return;
        if (this.pauses++ === 0) {
            clearTimeout(this.timer);
            this.millisLeft -= Date.now() - this.startedAt;
        }
        await wait;
        if (--this.pauses === 0 && !this.over) this.start();
    }

    clear(): void {
        this.over = true;
        clearTimeout(this.timer);
    }
}
