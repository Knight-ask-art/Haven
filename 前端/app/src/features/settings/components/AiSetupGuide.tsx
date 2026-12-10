/** First-use presentation only; provider state and actions remain owned by AiSettings. */
export function AiSetupGuide({ onCreate }: { onCreate: () => void }) {
  return (
    <div className="ai-setup-guide" aria-label="模型服务配置步骤">
      <p className="ai-setup-guide__title">连接你的第一个模型服务</p>
      <p className="ai-setup-guide__description">添加服务并配置 API Key 后，读取模型列表，选择默认模型。</p>
      <ol className="ai-setup-guide__steps">
        {["添加服务", "拉取模型", "选择默认模型"].map((label, index) => (
          <li key={label} aria-current={index === 0 ? "step" : undefined}>
            <span className="ai-setup-guide__number" aria-hidden="true">{index + 1}</span>
            <span>{label}</span>
          </li>
        ))}
      </ol>
      <div className="ai-setup-guide__empty">
        <p>尚未配置服务</p>
        <span>支持 OpenAI Compatible 接口</span>
        <button type="button" aria-label="新建配置" onClick={onCreate}>添加服务</button>
      </div>
    </div>
  )
}
