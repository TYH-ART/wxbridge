export function readWechatQuoteIntent(text: string): 'save' | 'transcribe' | 'retranscribe' | null {
  const request = text.replace(/\s+/gu, '').replace(/[。！!？?]+$/u, '')
    .replace(/(?:可以吗|行吗|好吗|好不好|可以不|行不行|吗|吧)$/u, '')
    .replace(/^(?:请|麻烦)?(?:能不能|可不可以|能否)?(?:帮我|给我)?(?:把|将|讲(?=这[句段条]))?/u, '');

  const noteAction = request.replace(/^这(?:句|段|条)(?:话|文字|消息|内容)?(?:帮我|给我)?/u, '');
  if (/^(?:我想留着|(?:记(?:录|下)?|存|保存|收录|收藏)(?:一下|起来|下来|(?:进|入|到)(?:我的)?(?:笔记|Obsidian)(?:里|中)?)?)$/iu.test(noteAction)) {
    return 'save';
  }

  const mediaAction = request
    .replace(/^(?:这(?:个|条|段)(?:视频|音频|语音)?(?:的(?:音频|语音|声音))?|(?:他|她|视频里)(?:说的话|说的|的声音|的语音))(?:帮我|给我)?/u, '');
  if (/^(?:重新|再)?提取(?:一下)?(?:文字|文本)$/u.test(mediaAction)) {
    return /^(?:重新|再)/u.test(mediaAction) ? 'retranscribe' : 'transcribe';
  }
  if (/^(?:重新|再)(?:转写(?:一下|一遍|一次)?|转成文字)$/u.test(mediaAction)) return 'retranscribe';
  if (/^(?:转写(?:一下|成(?:文字|文本))?|转(?:成|为)?(?:文字|文本)|做个转写)$/u.test(mediaAction)) {
    return 'transcribe';
  }
  return null;
}
