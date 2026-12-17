export class MissingDreamingSession extends Error {
  constructor() {
    super('上次整理的宿主会话记录已不存在或已被清理；已保存的记忆改动仍保留，可查看改动记录或重新开始整理。')
  }
}
