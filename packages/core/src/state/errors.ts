export class IllegalTransition extends Error {
  constructor(
    public readonly machine: string,
    public readonly from: string,
    public readonly event: string,
  ) {
    super(`Illegal ${machine} transition: ${event} from ${from}`);
    this.name = 'IllegalTransition';
  }
}
