// dsh-workbench · client 半
//
// 两个工作台（公众号 / 生图）+ 技能库，各一个 main 面板 + 侧栏菜单项。
// 每日热榜：7 天热榜归档（localStorage）
// 选题库 / 创作库 / 发布管理：**直接读写 SQLite**，走 node 半挂的官方 fetch 路由
//   GET  /api/workbench/topics          列选题
//   POST /api/workbench/topics          加 / 删 / 改状态
//   GET  /api/workbench/drafts          创作库
//   GET  /api/workbench/publishes       发布管理
//   GET  /api/workbench/health          数据层自检
// 同源相对路径，所以不需要知道宿主端口；鉴权由 connection 层处理。
//
// 机制契约（从可工作插件 @nagi-ovo/dsh-visualize 与 DSH 源码读出，写错就不渲染）：
//   0. register(options, Component) 的 options 必须带 name = 槽位名
//   1. sidebar.panellist 是 list 型 → { name, id, label, order }
//   2. main 是 chain/key 型 → { name, key, label }，且 key === 侧栏 id
//   3. 侧栏条目组件只渲染在 panelGlyph 里，是图标：props { size, active }
//   4. activePanelId 为 null 时 main 回落到 conversation

window.__ModuleLoader__.load({
	id: 'dsh-moyu-workbench',
	factory: (e) => {
		const React = e('react')
		const h = React.createElement

		/**
		 * 面板级错误边界。
		 * **渲染期抛异常时 React 会卸载整棵子树** —— 表现就是"白屏、什么都没有"，
		 * 而真正的原因只存在于浏览器控制台里，界面上看不到任何线索。
		 * 加这一层把错误显示在面板上：白屏变成一张能读的错误卡。
		 */
		class PanelBoundary extends React.Component {
			constructor(props) {
				super(props)
				this.state = { error: null }
			}
			static getDerivedStateFromError(error) {
				return { error }
			}
			componentDidCatch(error, info) {
				console.error('[dsh-workbench] 面板渲染出错', error, info)
			}
			render() {
				if (!this.state.error) return this.props.children
				const e = this.state.error
				return h('div', {
					style: {
						padding: '22px', font: '13px/1.75 system-ui, -apple-system, "Segoe UI", sans-serif',
						color: 'var(--dsw-alias-label-primary)', overflow: 'auto', height: '100%'
					}
				},
					h('div', { style: { fontWeight: 700, fontSize: '15px', marginBottom: '6px', color: '#b42318' } },
						'工作台渲染出错'),
					h('div', { style: { fontSize: '12.5px', opacity: 0.75, marginBottom: '10px' } },
						'下面是错误原文（按 F12 在控制台可看到完整堆栈）。把这段发我就能定位。'),
					h('pre', {
						style: {
							whiteSpace: 'pre-wrap', wordBreak: 'break-word', fontSize: '12px', lineHeight: '1.6',
							padding: '11px 13px', borderRadius: '8px', maxHeight: '52vh', overflow: 'auto',
							background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent)',
							border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)'
						}
					}, String((e && e.stack) || e)),
					h('button', {
						type: 'button',
						style: {
							marginTop: '12px', padding: '7px 16px', borderRadius: '8px', cursor: 'pointer',
							border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', background: 'transparent',
							color: 'inherit', font: 'inherit'
						},
						onClick: () => this.setState({ error: null })
					}, '重试渲染'))
			}
		}


		// ── 构建时快照：技能注册表 + 工作台技能包 + 素材归档（由 tools/build.py 生成） ──
		// SKILL_REGISTRY 是「资产视图」：系统里装了什么、各自被哪些流水线引用（单一来源）。
		// SKILL_PACKS 是「流程视图」：每个工作台的阶段编排，技能元数据引用同一份。
		const SKILL_REGISTRY = __REGISTRY_JSON__
		const SKILL_PACKS = __PACKS_JSON__
		const MATERIALS = __MATERIALS_JSON__

		function fmtHot(v) {
			const n = Number(v)
			if (!isFinite(n) || n <= 0) return '—'
			if (n >= 100000000) return (n / 100000000).toFixed(1) + ' 亿'
			if (n >= 10000) return (n / 10000).toFixed(1) + ' 万'
			return String(n)
		}

		// ── 数据层客户端：调 node 半的官方 fetch 路由 ──
		async function apiGet(path) {
			const res = await fetch(path, { credentials: 'same-origin' })
			let data = null
			try { data = await res.json() } catch (err) { /* 非 JSON */ }
			if (!res.ok) throw new Error((data && data.error) || ('HTTP ' + res.status))
			if (data && data.ok === false) throw new Error(data.error || 'unknown error')
			return data
		}
		async function apiPost(path, body) {
			const res = await fetch(path, {
				method: 'POST',
				credentials: 'same-origin',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(body)
			})
			let data = null
			try { data = await res.json() } catch (err) { /* 非 JSON */ }
			if (!res.ok) throw new Error((data && data.error) || ('HTTP ' + res.status))
			if (data && data.ok === false) throw new Error(data.error || 'unknown error')
			return data
		}

		// ── 触发 Agent 跑选题分析 ──
		// 用官方远程方法 session.prompt（schema 出处 dsh-api-session-controller/lib/typert.host.js）：
		//   { requestId, sessionId, mode: 'queue'|'steer', content: [{type:'text',text}], clientTimeZone? }
		//   → { accepted: true }
		// 注意 ctx.remote.* 返回统一信封 {ok, value} / {ok:false, error}，要解包。
		// ── 赛道（genre）：每篇不同，决定路由到哪个 skill ──
		// ⚠️ 与「账号定位」是两回事：
		//   账号定位 = config.yaml 的 article_category（社会文化观察），全局固定，只影响语气与审稿尺度
		//   赛道     = 每篇一个，存在 track 字段里，**决定选哪个选题/写作技能**
		// 2026-10-09 之前两者被混为一谈：route_writing 拿账号定位去匹配关键词，永远匹配不上，
		// 于是所有赛道都落到默认 A 类，B 类写作技能的分流形同死代码。
		// 赛道词表 = 两组并存，共 16 个（下拉直接由这里生成，加词只改这一处）。
		//
		// ① 通用赛道 8 个，由平台分类体系的 43 个分类归并而来（2026-10-09）。
		//    只有「娱乐与情感」和「AI 与科技」会改变技能路由；其余走同一套，
		//    分开是为了库里能筛选、以及让 Agent 知道该往哪个方向找角度。
		// ② 情感成长赛道 8 个（2026-11-16 按用户给定的分类表追加）。
		//    覆盖方向写在旁边——「赛道」影响的是「往哪个方向找角度」，
		//    这一列就是给 Agent 看的选题方向约束，别只当标签用：
		//      女性成长  自我价值 / 独立 / 选择
		//      健康养生  作息 / 饮食 / 身体信号
		//      人生感悟  经历 / 取舍 / 中年
		//      两性关系  沟通 / 边界 / 亲密
		//      婚姻经营  分工 / 冲突 / 长期
		//      情绪心理  内耗 / 焦虑 / 自处
		//      亲子家庭  养育 / 代际 / 陪伴
		//      职场成长  选择 / 边界 / 转型
		//
		// ── 赛道体系（2026-11-18 重构为 5 个一级 + 15 个二级垂类）──
		//
		// 一级赛道只做**展示分组**，不入库：一个内容只归一个二级垂类，
		// 一级纯粹是分组，入库要同步两份、还会出现「一级对、二级错」的组合。
		//
		// 设计依据：MECE（相互独立、完全穷尽）+ 从宏观到微观、从硬资讯到软内容。
		const TRACK_GROUPS = [
			{ label: '时事与社会', items: ['社会民生', '国际与时事'] },
			{ label: '科技与商业', items: ['AI 与科技', '财经与商业'] },
			{ label: '生活与文化', items: ['文化与生活', '娱乐', '体育', '健康'] },
			{ label: '教育与家庭', items: ['教育', '亲子家庭'] },
			{ label: '个人成长与情感', items: ['职场', '情绪心理', '两性关系', '女性成长', '人生感悟'] }
		]
		// 平铺清单由分组派生 —— **不要手写第二份**，否则加一个垂类要改两处、必然漏一处。
		const GENRES = TRACK_GROUPS.reduce((a, g) => a.concat(g.items), [])

		// ── 方向 → 正文必须兑现什么（2026-11-30 加）──
		//
		// 为什么要在写稿侧也放一份：方向原先只在 topic-pipeline.py 里定义，
		// 选题阶段 Agent 知道「这个方向要兑现什么」，但写稿阶段只收到一个方向名字
		// （writingPrompt 里 `**选题方向**：实用`），等于把要求丢在选题库里了。
		// 结果就是选题听起来对、写出来空。
		//
		// ⚠️ 这份必须与 tools/topic-pipeline.py 的 DIRECTIONS[d]['must'] 保持一致。
		// 两边都是「承重墙」：那边管选题时选得对不对，这边管写稿时兑不兑得出来。
		// 改一处就要同步改另一处（语言不同，没法共用常量，只能靠这条注释互相提醒）。
		const DIRECTION_MUST = {
			'共情': '写出那个处境里一个具体动作或一句心里话（谁、在什么时候、做了什么），让读者认出自己；不能只总结感受、不能通篇说「我们都太累了」这种空话。',
			'拆解': '给出可以一条条数清的因果链（因为 A 所以 B，B 又导致 C），每一环都要有素材里的事实或数据撑着；不能只说「这里面水很深」。',
			'反差': '先把「大家以为的」明确立出来，再拿证据推翻，最后解释为什么会反过来。反转必须给机制，不能只甩一个意外结论就走。',
			'代价': '把代价落到具体的人、具体的时间点和具体的损失上（谁、几年、多少钱/多少健康/多少关系）；不能泛泛说「代价很大」。',
			'实用': '给出 N 条可执行的做法（条数要与标题承诺一致），每条说清什么时候用、怎么说/怎么做；不能只有「要多沟通」这类正确但没法执行的建议。'
		}

		/** 反查某个二级垂类属于哪个一级（列表里显示上级用）。查不到返回空串。 */
		function trackParent(track) {
			const t = String(track || '')
			if (!t) return ''
			for (const g of TRACK_GROUPS) {
				if (g.items.indexOf(t) >= 0) return g.label
			}
			return ''
		}

		// 选它表示「不预设」：track 存空串，由 Agent 在选题时按标题判断。
		// 为什么不把它当一个赛道（2026-11-18）：它不是分类，是"自动化功能"——
		// 由 Agent 建稿时自己定。放进赛道列表会让统计出现「自动判断」这一档，
		// 但它不指向任何内容主题。保留下拉选项是因为用户确实需要"让 Agent 决定"。
		const AUTO_GENRE = '自动判断（由 Agent 按标题定）'

		// ── 创作配置：写作技能候选 ──
		// 与技能包第 5 段「写正文」的成员表一致，**不再按赛道自动路由**：
		// 自动路由的老逻辑是「娱乐/AI 类走 B，其余走 A」，实测会把用户想用的技能挡掉，
		// 而且 B 类技能过不了 A 类的 aws 配额门禁，选错了要到审稿阶段才暴露。
		// 现在改成用户在这里手工选，选完就按这个写，不再猜。
		// klass：A 类过 aws 配额门禁（导语 80-128 字等），B 类跳过。
		// 写作技能清单。
		// 按「能不能从零写出一篇稿」分三组——这是能不能放进「创作配置」的唯一判据：
		//   from_zero  给主题/素材即可产出全文，适合当写稿技能
		//   rewrite    必须先有稿才能改，放进创作配置会误导
		//   other      不产出稿子（蒸馏风格、出标题…）
		// 每个 name 都必须在 skills 目录里真实存在，build.py 会逐个校验。
		// ── 写作技能清单 ────────────────────────────────────────────────
		//
		// 【什么技能能进这里】
		// 必须是「写作方法论」型技能：只规定怎么写，接受「主题+素材+角度」作为输入，
		// 输出一份 Markdown 正文。redfox 那类「工具型」技能（自带安装步骤、
		// 输入是关键词、输出直接到 article.md）不能进——与本项目管线冲突，已移除：
		//   · wechat-write      输入是关键词，自己抓爆款写，不读用户素材
		//   · visual-ops-writer 自带配图并直接产出 article.md，与 finalize 管线重复
		//
		// 【新增一个写作技能要做的事】
		// 1. 把技能装到 .dsh/skills 或 ~/.dsh/skills，确认有 SKILL.md
		// 2. 在下面加一项，字段含义见 REQUIRED_SKILL_FIELDS
		// 3. 跑 python dsh-workbench/tools/build.py --no-fetch
		//    它会校验 name 真实存在、covers 值合法、klass 只能是 A/B
		// 4. 想让它默认配某个风格，填 defaultStyle 为风格 code（如 MS-006）
		//
		// 【covers 怎么填】对照 SKILL.md 的步骤，看它自带骨架哪几步：
		//   load 准备 / digest 吃透素材 / angle 定角度 / outline 出骨架
		//   write 写正文 / check 自检 / deliver 交付
		// 没自带的，骨架会在写作指令里标注「必须补上」，Agent 会照做。
		const SKELETON_KEYS = ['load', 'digest', 'angle', 'outline', 'write', 'check', 'deliver']
		const REQUIRED_SKILL_FIELDS = {
			name: '技能目录名，必须与 SKILL.md 所在目录同名',
			title: '界面上显示的中文短名',
			klass: 'A 或 B。A 要过 aws 配额门禁；B 跳过配额、用自己的检查器',
			kind: 'from_zero 能从零写稿（才进创作配置）/ rewrite 改写已有 / other 不写稿',
			covers: '自带骨架哪几步，取值见 SKELETON_KEYS',
			hint: '一句话说明，显示在按钮下方',
			defaultStyle: '可选。选此技能时自动切到该风格 code',
		}

		// BEGIN SHARED WRITING
		const WRITING_SKILLS = [
			{ name: 'aws-wechat-article-writing', title: '公众号写稿', klass: 'A', kind: 'from_zero',
			  // aws 自带 ①②⑤⑥⑦（准备/吃透素材/写正文/自检/交付），缺 ③定角度 ④出骨架
			  covers: ['load', 'digest', 'write', 'check', 'deliver'],
			  hint: '通用长文写作，从主题或提纲生成完整初稿；要过 aws 配额门禁' },
			{ name: 'write-entertainment-wechat-articles', title: '娱乐成稿', klass: 'B', kind: 'from_zero',
			  // 娱乐套件有自己完整的叙事规范，默认配「娱乐叙事体」
			  defaultStyle: 'MS-007',
			  // 娱乐套件最完整：13 步覆盖了骨架全部 7 个阶段，骨架对它只是复核
			  covers: ['load', 'digest', 'angle', 'outline', 'write', 'check', 'deliver'],
			  hint: '娱乐/情感题材专用，把素材写成有场景有叙事的成稿' },
			{ name: 'khazix-writer', title: '卡兹克长文', klass: 'B', kind: 'from_zero',
			  // 选这个技能默认带上配套风格：技能与风格同源，成套用才对
			  defaultStyle: 'MS-006',
			  // 该技能有「第一步理解素材」「结构模板」，但没写「准备」和「交付确认」
			  covers: ['digest', 'angle', 'outline', 'write', 'check'],
			  hint: '卡兹克风格：观点锐利、节奏快、爱用短句' },
			// 墨鱼方法论（2026-11-19 加）
			//
			// 这是**自研的方法论技能**，和其他三个技能的区别：
			//   别的技能管「这类题材怎么写」，它管「什么算写得好」——
			//   结构怎么搭、观点放哪、中段怎么防读者流失、语言要什么质感。
			//
			// covers 留空：它不给步骤划分，只给判断标准。
			// 骨架七步照走，每一步都按它的标准来判。
			//
			// 为什么现在做成「可选」而不是常驻：
			//   它还没有经过实测验证。先在列表里让用户能选、能对比，
			//   跑过几篇确实比旧技能好，再考虑提到常驻底座（那样就不必选了）。
			{ name: 'moyu-writer', title: '墨鱼', klass: 'B', kind: 'from_zero',
			  // 默认配套「墨鱼风格」（MS-008）：技能管「什么算写得好」，风格管「用谁的口气写」，
			  // 两样成套用，选墨鱼就自动带上墨鱼风格。
			  defaultStyle: 'MS-008',
			  covers: [],
			  // pinned：排到技能列表第一位（2026-11-23 用户要求）。
			  // 用标记而不是挪数组位置 —— 以后想让别的技能第一，给它加同一个标记就行。
			  pinned: true,
			  hint: '自研方法论：管结构、观点位置、中段留存、语言质感，不限题材' },
		]

		// END SHARED WRITING

		// 【已移除的技能】2026-11-07 清理。保留记录，避免以后又被人加回来：
		//   wechat-write            输入是关键词不是素材，自己抓爆款写，与骨架②冲突
		//   visual-ops-writer       自带配图并直接产出 article.md，与 finalize 管线重复
		//   wechat-rewrite          需要先有文案才能改，不是从零写
		//   multi-rewrite           同上，多平台改写需先有稿
		//   multi-copywrite-alchemy 产出风格提示词而非稿件，属于「风格库」的活
		// 判据：能不能只给「主题+素材+角度」就产出一份完整正文。不能的都不进。

		// 创作配置只列「能从零写稿」的；改写类需先有稿，其他不产出稿件。
		// 排序：pinned 的排最前，其余保持原顺序（sort 是稳定排序，不打标记的相对次序不变）。
		const WRITABLE_SKILLS = WRITING_SKILLS
			.filter((s) => s.kind === 'from_zero')
			.slice()
			.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0))


		// 字数预设：与截图里的短文/中等/长文三档一致，滑杆可再细调。
		const WORD_PRESETS = [
			{ key: 'short', label: '短文', min: 300, max: 500 },
			{ key: 'medium', label: '中等', min: 1200, max: 1500 },
			{ key: 'long', label: '长文', min: 2000, max: 2500 }
		]

		// 创作风格已改为**从风格库读取**（/api/workbench/styles），不再是写死的预设。
		// 原来那五个写死的字符串从来没进过写作指令，选了也不生效，已删除。

		/** 按来源平台 + 标题关键词预填赛道；用户在弹窗里可改，**改了就以用户的为准**。 */
		function guessGenre(row) {
			const s = String((row && row.title) || '')
			const p = String((row && row.platform) || '')
			// ── 15 个二级垂类的预填规则（2026-11-18 按新体系重排）──
			//
			// **顺序是这段代码里唯一重要的东西**：越具体、越不容易误判的越靠前。
			// 排在后面的会用更宽的词兜底，一旦顺序错了，
			// 「带娃焦虑」会被判成职场/情绪，而不是亲子家庭。
			//
			// 预填只是建议值：用户看到不对手动改即可，所以这里追求「多数时候对」，
			// 不追求「绝不判错」（那不可能，标题信息量本来就不够）。

			// AIHOT 两个频道直接归科技，不用看标题
			if (p === 'AI·热点' || p === 'AI·资讯') return 'AI 与科技'
			// 「网传X系AI编造」是辟谣新闻，归社会民生，别被 AI 两字带走
			if (/AI 编造|AI造谣|系AI|AI生成.*谣言/.test(s)) return '社会民生'

			// ① 先判最具体的垂类（专业词密度最高、误判率最低）
			if (/国足|球|赛季|夺冠|奥运|全运|运动员|冠军|比赛|球队|联赛|亚锦赛|世界杯|中超/.test(s)) return '体育'
			if (/健身|养生|健康|医疗|疾病|疫苗|体检|睡眠|作息|减肥|血压|血糖|血管|癌|手术|医生|医院|营养|长寿/.test(s)) return '健康'
			if (/育儿|带娃|宝宝|婴儿|幼儿|辅食|断奶|二胎|三胎|亲子|陪伴|代际|隔代|月子|产假|全职妈妈/.test(s)) return '亲子家庭'
			if (/焦虑|抑郁|内耗|情绪|心理|自愈|疗愈|压力|崩溃|失眠|孤独|自我怀疑|心态|正念|冥想/.test(s)) return '情绪心理'
			if (/恋爱|爱情|婚姻|出轨|复合|分手|相亲|择偶|彩礼|婚外情|异地恋|婆媳|两性|亲密关系|暧昧|前任/.test(s)) return '两性关系'
			if (/女性|女人|全职太太|独立女性|女性觉醒|性别|女权|中年女性|职场女性|剩女|产后|大女主|女性主义/.test(s)) return '女性成长'
			if (/高考|考研|中考|学校|老师|教师|上学|入学|招生|考试|课堂|学费|学位|补课|双减/.test(s)) return '教育'
			// 「职场」只认打工人视角的词。离职/裁员/工资 这类公司事件词归财经 ——
			// 否则「英伟达财报…黄仁勋离职」会被预填成职场文（实测踩到）。
			if (/职场|上班|加班|求职|跳槽|副业|时间管理|面试|简历|升职|裸辞|内卷|绩效|通勤/.test(s)) return '职场'

			// ② 再判主题型赛道
			if (/明星|综艺|演员|歌手|影视|剧|动漫|搞笑|段子|粉丝|网红|直播|塌房|绯闻|官宣|演唱会|票房|娱乐圈|偶像|选秀|影帝|影后|片酬|代言/.test(s)) return '娱乐'
			if (/AI|大模型|芯片|算法|机器人|算力|开源|编程|开发者|数码|手机|电脑|科学|航天|量子|诺贝尔/.test(s)) return 'AI 与科技'
			if (/美国|日本|俄罗斯|俄|乌克兰|外交|联合国|欧洲|中东|总统|以色列|伊朗|朝鲜|军事|军演|俄乌|加沙|对华|特朗普|普京|欧盟|北约|停火|也门/.test(s)) return '国际与时事'
			if (/股|基金|房价|楼市|财报|营收|融资|上市|消费|税率|工资|经济|商业|创业|公司|企业|汽车|新能源车/.test(s)) return '财经与商业'
			if (/文化|历史|文物|博物馆|古籍|诗|书|电影|展览|美食|菜|旅游|景区|摄影|生活|家居|宠物|非遗/.test(s)) return '文化与生活'

			// ③ 最后是宽口径的兜底：人生感悟 → 社会民生
			if (/人生|感悟|中年|释怀|遗憾|后悔|命运|活着|意义|珍惜|放下|成长|随笔|杂谈|岁月|老去|平凡|和解|通透/.test(s)) return '人生感悟'
			return '社会民生'
		}
		const ANALYSIS_PROMPT = [
			'[工作台自动触发] 从素材生成选题 · 四步加工流程。',
			'',
			'**这次不是让技能自由发挥，而是走固定四步。** 四个入口（自动分析 / 热榜手工 / 爆文库 / 新增素材）共用这一套。',
			'',
			'## 第一步：准备',
			'1) 跑 `python dsh-workbench/tools/workbench-db.py list-jobs --status running`；有超过 10 分钟未更新的 running 任务先复位成 pending。',
			'2) 跑 `python dsh-workbench/tools/topic-pipeline.py --job <id>`（单条）或 `--date <日期>`（每日批量）。',
			'   它会在 `_tmp/topic-prompts/` 下写出加工指令，每份含：素材信息、是否需要搜原文、该从哪两个方向切。',
			'',
			'## 第二步：逐份加工（核心）',
			'',
			'读每一份 `_tmp/topic-prompts/*.md`，严格按里面的四步做：',
			'',
			'**① 补全素材**（指令里标了「必做」才做）',
			'   标题信息量不足时，用 web_search 搜原文，拿到：时间、地点、当事人原话、具体数字、事情经过。',
			'   搜不到就明说「搜不到」，不要编。',
			'',
			'**② 拆解素材**',
			'   逐条列：已知事实（时间/人物/数字/原话/动作）、缺口（写作前还要补什么）、公共命题（2-3 个候选）。',
			'   每个命题说明读者的需要及材料支持的范围。',
			'',
			'**③ 定方向（差异化在这里）**',
			'   指令里列出了可选方向（共情/拆解/反差/代价/实用），由你按素材自选。',
			'   **硬要求：同一条素材的多个选题方向必须不同、对同一批事实给出不同解读。**',
			'   如果两个选题读起来是同一个调性、只换了措辞，就是没做到差异化，重写。',
			'',
			'**④ 出选题**',
			'   每个方向产出 1 个选题，必须带齐：',
			'   · 5 个候选标题，**每个标明用的是哪条公式**（见下方「标题 10 条公式」）',
			'     ——不是按「数字/对比/原话/悬念」这种风格形容词写，那只是换措辞；',
			'     要按公式的**结构**写：熟悉事+意外结果 / 普通人+不寻常结果 / 一句干脆的判断……',
			'   · 公共命题、方向、文章类型、选型理由及材料能兑现的一句话承诺。',
			'   · **读者是谁（reader_who）**——用「他正处在什么处境」定，要让某一类人读到说「这说的就是我」，不要只写领域（「关心教育的人」这种等于没定义）',
			'   · **作者站位（author_role）**——作者站在读者的哪个位置说话，跟着读者处境走，让人觉得「他和我在一边」而不是「他站在上面指导我」',
			'   · **读者为什么点**——具体到内心独白，不要「想了解」这种空话',
			'   · **读完多知道什么**——不能是「知道了这件事」，要「理解了什么」',
			'   · **为什么会转发**——转发时他会说什么话',
			'   · 四维评分：情绪势能 / 差异化 / 受众基数 / 时效窗口，各 0-5 分',
			'',
			'   **及格线**：情绪势能 ≥3 或 受众基数 ≥3',
			'   **优秀线**：及格 且 差异化 ≥3',
			'   不合格的选题不要提交。',
			'',
			'   **⚠️ reader_who 和 author_role 是必填，不是可选项。**',
			'   这两个决定「对谁说话」「站哪说话」——没有它们，写稿只能按通用口吻，共情就没了。',
			'   判断标准随题材和类型变（不是一套模板）：',
			'   · reader_who：讲处境→用「正处在什么状态」；讲办法→用「试过什么、卡在哪」；讲知识→用「知道什么、还缺什么」；讲选择→用「正面临什么选择」',
			'   · author_role：读者在难处里→站旁边；读者想弄明白→一起找答案；读者面临选择→过来人但不替人做主；读者看故事→就是讲故事的人',
			'',
			'## 标题 10 条公式（**必读，标题按这个写**）',
			'',
			'**10 条公式全部可用**，按素材特征选最贴合的 5 条。',
			'分类维度不是修辞手法，是**读者能拿走什么**：',
			'',
			'| # | 公式 | 读者拿走 | 结构要求 |',
			'|---|---|---|---|',
			'| 01 | 场景 + 现成话术 | 能直接说的话 | 前半句钉死那个场景，后半句给能说出口的话 |',
			'| 02 | 数字 + 能拿走的东西 | 一份现成清单 | 开头就给数字，让人知道进来能挑 |',
			'| 03 | 熟悉事 + 意外结果 | 一个答案 | 前半句立「大家以为的」，后半句甩反常结果，**答案不说完** |',
			'| 04 | 折磨人的小动作 + 说到心里的话 | 「对，我也这样」 | 写具体动作，**不要写「内耗」** |',
			'| 05 | 羡慕状态 + 共同点 | 别人怎么做的 | 前半句立让人羡慕的状态，后半句「都有一个共性」 |',
			'| 06 | 熟悉物 + 没想过的问题 | 一个答案 | 问一个有点好笑又真把人问住的问题 |',
			'| 07 | 普通人 + 不寻常结果 + 过程 | 过程细节 | 前半句给人+不寻常结果（带数字），「怎么做到的」留白 |',
			'| 08 | 小钱 + 久困的麻烦 + 办法 | 一个解法 | 先点具体麻烦，再说几块钱解决了 |',
			'| 09 | 快到的日子 + 马上要用的东西 | 现成素材 | 日子写在前面，后面说要用的东西 |',
			'| 10 | 大家都关心的事 + 一句干脆的判断 | 一个立场 | 一句话把立场说死，但**必须跟一个具体例子** |',
			'',
			'### ⚠️ 每条公式的**适用判据**（先判素材，再选公式）',
			'',
			'**这一步最容易错。** 公式名只是标签，套错标签的标题看着像那么回事，其实拿不走东西。',
			'选公式前先问：这条素材**到底能给出什么**？对不上就别用那条公式。',
			'',
			'原话应能复述，清单要有独立条目，反差要有证据，群体规律需要相应范围的材料。',
			'人物过程需要行动记录，解法需要适用条件，时效需要日期，判断需要理由。',
			'候选应覆盖不同的读者收益。同义改写、数量修饰和脱离语境的引语不能创造新角度。',
			'### 选首选：按这个评分，不要按输出顺序',
			'',
			'给 5 条各打 0-10 分，**选最高分当 `title`**（首选）：',
			'- 公式用得对（真符合那条公式的适用判据）：**+4**',
			'- 有具体数字或具体动作：**+3**',
			'- 前 12 字里就有钩子（手机列表只显示这么宽）：**+2**',
			'- 无硬禁问题：**+1**',
			'',
			'数字对应有意义的数量或结果。引语须能追溯到说话人并保留原意。',
			'',
			'同分时优先选**读者能拿走东西最多**的那条。',
			'',
			'**硬禁（命中就重写）**：',
			'- ❌ 抽象词收尾：「本质」「格局」「心态」「认知」「逻辑」「意义」「价值」「算过账」「是感动」',
			'  —— 读者看完等于没看，换成具体的人/事/动作',
			'- ❌ 结论式**「不是X，是Y」和「是X，不是Y」**——两种语序都算。',
			'  共同点是**把答案说完了**，读者看完标题就知道你想说什么，不需要点进去。',
			'   问句点出可辨认的对象，答案在正文兑现。',
			'- ❌ 纯抽象主语（「可读性差不是…」「认知决定…」）——没有具体的人或事',
			'- ❌ 三个以上并列事实——顿号堆砌，没有一个「人」',
			'- ❌ 空问句「为什么XX」——后面必须跟具体对象',
			'- ❌ 抽象隐喻（「背后是两个不同的大脑」）——让人猜，而好标题不需要猜',
			'- ❌ **元叙述**：标题在**评价自己的内容**，而不是直接给内容。',
			'  典型：「这四个字值得看清」「这事别不当回事」「这句话值得一说」「值得每个人想想」。',
			'  这和上面「结论式」是同一类毛病的两面——结论式把答案说完了，元叙述则是**只吆喝不给货**。',
			'  改法：把「值得看清」的那四个字直接摆出来，让读者自己判断值不值得看。',
			'- ❌ **数字含混**：「多个」「一系列」「好几种」「若干」「大量」——这不是数字。',
			'  要写具体：7 条、50 岁、209 页、3 种都行；给不出具体数，就别用数字型公式（02/07）。',
			'- ❌ **承诺了给不出的东西**：标题写「附清单」「附话术」「附步骤」，正文就必须真有这一块；',
			'  写不出来就把承诺从标题里删掉，不要留一个兑不了的钩子。',
			'- ❌ **编造数据**：下载量、阅读量、样本量、涨了多少倍 —— 素材里没有的，一个字都不许编。',
			'- ❌ **重词撑场面**：「震惊」「重磅」「炸裂」「炸了」「必看」「不看后悔」——',
			'  这类词不提供信息，只是喊，读到就知道是标题党。',
			'',
			'**主标题长度**：18–32 字（公众号信息流两行内能读完）。',
			'  短于 18 字通常信息不够（读者不知道能得到什么）；长于 32 字会被截断。',
			'  有具体对象/数字的，尽量放进前 16 字——列表里只显示这么宽。',
			'',
			'**每条标题输出时带上 formula 字段**（如 "03"）和 formula_name（如 "熟悉事+意外结果"）。',
			'',
			'## 输出格式（严格按这个 JSON，不要加解释文字）',
			'',
			'```json',
			'{',
			'  "material": {',
			'    "source_key": "原样带回素材 key",',
			'    "platform": "原样带回平台",',
			'    "url": "原样带回原文链接，没有就空串",',
			'    "title": "原样带回标题",',
			'    "facts": ["事实1", "事实2"],',
			'    "missing": ["缺口1"],',
			'    "themes": ["命题1", "命题2"]',
			'  },',
			'  "topics": [',
			'    {',
			'      "title": "首选标题（5 个里评分最高的那条）",',
			'      "viewpoint": "有作者判断时保留其立场，否则留空",',
			'      "reader_who": "读者是谁：用处境定义，不要只写领域（必填）",',
			'      "author_role": "作者站在读者的哪个位置说话（必填）",',
			'      "angle": "切入角度：从谁的视角或哪个场景进入",',
			'      "titles": [',
			'        {"title": "候选1", "formula": "03", "formula_name": "熟悉事+意外结果"},',
			'        {"title": "候选2", "formula": "07", "formula_name": "普通人+不寻常结果+过程"},',
			'        {"title": "候选3", "formula": "06", "formula_name": "熟悉物+没想过的问题"},',
			'        {"title": "候选4", "formula": "10", "formula_name": "一句干脆的判断"},',
			'        {"title": "候选5", "formula": "02", "formula_name": "数字+能拿走的东西"}',
			'      ],',
			'      "public_theme": "这条触达的公共命题",',
			'      "direction": "共情 / 拆解 / 反差 / 代价 / 实用",',
			'      "article_form": "辟谣式、判断式、实测式、故事式、清单式、共鸣式、介绍型、教程型、格言式中选一",',
			'      "form_reason": "哪些材料支持这一类型",',
			'      "reader_promise": "正文能兑现的读者收益",',
			'      "structure_type": "story / problem / counter / list / timeline / contrast 中选一",',
			'      "reader_why_click": "读者内心独白",',
			'      "reader_what_get": "读完理解了什么",',
			'      "reader_why_share": "转发时他会说什么",',
			'      "digest": "摘要，能独立成立",',
			'      "outline": [{"heading": "这节要讲的那件事（写实内容，如「他这一拉，拉的是拉链」）", "words": 250, "gist": "..."}],',
			'      "word_count": "整数，必须落在所选 article_form 的篇幅区间内（格言式240-1000/共鸣式500-1200/判断式600-1200等），不要默认1800",',
			'      "scores": {"emotion": 4, "difference": 3, "audience": 4, "window": 2}',
			'    }',
			'  ]',
			'}',
			'```',
			'',
			'**titles 必须是 5 条**，每条带 formula 和 formula_name。少给或只给 3 条都算没按格式做。',
			'',
			'**outline 的 heading 必须是实内容，不许写位置词。**',
			'  ❌ 禁止：「开头」「结尾」「落点」「回扣」「引入」「过渡」「总述」「归纳」「例1」',
			'     ——这些只说明「这里是第几段」，读者光看标题不知道这节讲什么，等于没标题。',
			'  ❌ 也禁止口语版占位：「说到底」「说句实在的」「话又说回来」。',
			'  ✓ 正确：把这一节真正要讲的那件事写成标题，落在一个具体的人、事、数字或判断上。',
			'     如「他这一拉，拉的是拉链，收的是体面」「按流程该有人扶他，可他没等」。',
			'  首节和末节尤其容易写成「开头」「回扣」——**这两处最要盯**，必须写出实内容。',
			'',
			'## 第三步：落库',
			'',
			'**落库前必须先定赛道**（2026-12-02 加，这是硬要求）：',
			'',
			'`--track` 传的那个值决定这篇稿子后面走哪套写作技能、哪个风格、配哪个号，',
			'**判错一次，后面全歪**。所以不许照抄素材块里的赛道，必须按内容自己判：',
			'',
			'  · 素材块显示具体赛道名 → 那只是关键词粗匹配的结果，**你对内容有把握时可以改**。',
			'  · 素材块显示「素材未匹配到关键词」→ 这一项就是空的，**你必须自己判，不许留空**。',
			'',
			'**只能从这 15 个里选一个，逐字照抄，不许自造、不许写「综合」：**',
			'',
			'  时事与社会 → 社会民生 / 国际与时事',
			'  科技与商业 → AI 与科技 / 财经与商业',
			'  生活与文化 → 文化与生活 / 娱乐 / 体育 / 健康',
			'  教育与家庭 → 教育 / 亲子家庭',
			'  个人成长与情感 → 职场 / 情绪心理 / 两性关系 / 女性成长 / 人生感悟',
			'',
			'判断方法：**看这篇讲的核心对象是谁，不是看它出现在哪个榜单。**',
			'  · 讲企业销量、财报、行业格局 → 财经与商业（不是「文化与生活」）',
			'  · 讲比赛、球队、运动员 → 体育',
			'  · 讲人事任免、政策、国际关系 → 国际与时事 / 社会民生',
			'  · 讲天气、案件、公共安全、社保 → 社会民生',
			'  · 讲看剧、追星、综艺 → 娱乐',
			'  · 讲看病、疾病、养生 → 健康',
			'  · 讲育儿、亲子、家庭教育 → 亲子家庭 / 教育',
			'',
			'⚠️ 「文化与生活」是**内容确实关于生活方式、审美、文化现象**时才用，',
			'  它**不是「不知道归哪类」的垃圾桶**。今天 20 条里 18 条都判成它，就是滥用。',
			'',
			'把产出的 JSON 存成文件，然后跑：',
			'```',
			'python dsh-workbench/tools/topic-pipeline.py --save --json <你写的json路径> --track <赛道>',
			'```',
			'它会校验并写进 topics 表，同时打印每个选题的及格情况。',
			'**赛道不在 15 个清单里会直接被拒绝落库**，不会静默存进去。',
			'',
			'## 第四步：回报',
			'',
			'简短说明：加工了几条素材、产出几个选题、各自什么方向、评分多少。',
			'不要展开写正文，也不要顺手建草稿——写作技能由用户在创作配置里手选。',
			'',
			'**每日批量目标**：10 条素材 × 2 个方向 = 20 个选题。不足就如实报数，不硬凑。'
		].join('\n')

		// BEGIN SHARED WRITING
		// ── 创作库阶段机（对应流水线 5→11 段） ──
		//
		// **到 draftbox（已入草稿箱）就结束**（2026-12-02 修）。
		// 原来后面还有一个 published（已群发），但工作台只把稿子传进公众号草稿箱，
		// 群发是用户在公众号后台手动点的 —— 程序收不到那个事件，
		// 所以 published 永远不会有数据（实测全库 0 篇）。
		// 留一个到不了的状态，会让界面上的阶段链误导人，已删除。
		// 发布管理页里的「方式：群发」是另一回事（publishes 表，publish.py 的能力），
		// 那个保留 —— 它记的是「这次发布动作是怎么做的」，不是稿子的阶段。
		//
		// 配图中的标记存在 config_json 里，30 分钟自动失效。
		// 为什么要超时：Agent 那边万一失败没回写，按钮不能永远灰着。
		const ILLUSTRATING_TTL_MS = 30 * 60 * 1000
		function illustratingAt(draft) {
			try {
				const c = JSON.parse((draft && draft.config_json) || '{}')
				const t = Number(c.illustratingAt) || 0
				return t > 0 ? t : 0
			} catch (e) { return 0 }
		}
		function isIllustrating(draft) {
			const t = illustratingAt(draft)
			if (!t) return false
			return (Date.now() - t) < ILLUSTRATING_TTL_MS
		}

		const DRAFT_STAGES = ['queued', 'draft', 'polished', 'reviewed', 'formatted', 'illustrated', 'draftbox']
		const DRAFT_LABEL = {
			queued: '待写', draft: '初稿', polished: '已打磨', reviewed: '已审稿',
			formatted: '已排版', illustrated: '已配图', draftbox: '已入草稿箱'
		}
		// 阶段动作名。2026-11-10 改：formatted 从「配图」改成「插入图位」。
		// 配图改为用户手工发起（右侧独立的「配图」按钮），
		// 避免文章还要改的时候就烧掉一次生图额度。
		const DRAFT_ACTION = {
			queued: '开始写', draft: '打磨', polished: '审稿',
			// illustrated 的「入草稿箱」由操作列专门那颗按钮承担（要先选公众号）。
			// 这里留空，否则同屏会出现两颗同名按钮，点哪颗行为不一样，人会懵。
			reviewed: '排版', formatted: '插入图位', illustrated: null
		}
		function nextStage(status) {
			const i = DRAFT_STAGES.indexOf(status)
			return i >= 0 && i < DRAFT_STAGES.length - 1 ? DRAFT_STAGES[i + 1] : null
		}

		// 写作阶段指令：按 skill / skill_class 决策，A 类要过 aws 配额门禁
		const WRITING_PROMPT = [
			'[工作台自动触发] 用 list-drafts 读取草稿，按实际状态继续。以下命令中的 <目录> 指该草稿目录。',
			'queued：按创作八阶段完成正文、审改与标题复核，将改后正文保存为 <目录>/draft.md，**然后必须调用 set-draft 回写 status=draft、words（正文汉字数）、path（草稿目录）**。',
			'⚠️ 只把 draft.md 写到磁盘不算完成：界面靠 drafts 表里的状态和字数判断进度，不回写的话稿子写完了界面仍显示「尚未收到写作进度」。回写是收尾的必做动作，不是可选。',
			'draft：按草稿所选技能打磨，保留作者观点和事实。**风格权重最高**——但别抠风格文件里的数字指标，那会写成机器腔。像人说话那样重写一遍：大白话是底色，带口头语、偶尔跳跃、句子有长有短；金句/引用只留一两处承接主题的，别满篇对仗堆砌。事实和观点一个字都别动。运行 `python dsh-workbench/tools/check-all.py <目录> --stage=draft`，处理实际阻断项并复查，通过后回写 polished。',
			'polished：用 aws-wechat-article-review 审稿，按实际问题修订，再运行 `python dsh-workbench/tools/check-all.py <目录> --stage=review`。依据检查结果处理阻断项，提示项结合上下文判断，通过后回写 reviewed 和 reviewIssues。',
			'reviewed：先按排版规则补齐图位。按正文汉字数每 500 字向上取整，至少一张、最多五张，沿正文均匀分布。已有合规图位直接沿用；新增图位使用独占一行的 ![类型：画面描述](placeholder)，前后留空行。',
			'图位就绪后运行 `python dsh-workbench/tools/finalize.py <目录> --allow-placeholder` 生成预览，再运行 `python dsh-workbench/tools/check-all.py <目录> --stage=layout` 检查排版产物。失败时修正并重新排版、复查。',
			'排版检查通过后用 set-draft 回写 status=formatted，自动创作至此停止。简报正文位置和标题复核结果；配图及发布由用户手动发起。',
			'本轮作者提供了亲历记录时，先用 set-draft 把它写进草稿 materials 并标注【作者亲历】，再写正文。没有记录的动作、对话、场景和当下感受，不得用第一人称写成亲历；改写成有出处的转述或公开事实。',
			'每次回写只提交实际完成的状态和产出字段，保留原标题。'
		].join('\n')
		// END SHARED WRITING

		// 两次投递之间的冷却，避免连点造成多轮运行
		const TRIGGER_COOLDOWN_MS = 90 * 1000
		let lastTriggerAt = 0

		/** 每日批量生成选题的指令。点「生成今日选题」时投递给 Agent。 */
		function dailyTopicPrompt(dateStr, tracks, count) {
			const sub = String(tracks || '').trim()
			const n = Math.max(1, Math.min(10, parseInt(count, 10) || 1))
			const args = ['--date ' + dateStr, '--count ' + n]
			// 赛道只在订阅了才传 —— 不传就是全赛道都看
			if (sub) args.push('--tracks "' + sub + '"')
			return [
				'[工作台自动触发] 生成今日选题 · 每日批量。',
				'',
				'1) 先跑 `python dsh-workbench/tools/topic-pipeline.py ' + args.join(' ') + '`',
				'   ' + (sub
					? '**只在订阅赛道「' + sub + '」里挑**，按标题关键词归类后筛选。'
					: '不限赛道。'),
				'   它会挑 ' + n + ' 条最值得写的素材（多平台共振 > 榜位 > 标题信息量），'
					+ '各写一份加工指令到 `_tmp/topic-prompts/`。',
				'',
				'2) 逐份读 `_tmp/topic-prompts/material-*.md`，严格按里面的四步做：',
				'   ① 补全素材（标了「必做」的才搜）',
				'   ② 拆解素材（事实 / 缺口 / 公共命题）',
				'   ③ 定方向（指令指定的 2 个方向，必须给出不同解读）',
				'   ④ 出选题（带类型、选型理由、读者承诺、读者三问及评分）',
				'',
				'3) 每份产出的 JSON 存到 `_tmp/topic-results/material-NN.json`，然后：',
				'   `python dsh-workbench/tools/topic-pipeline.py --save --json _tmp/topic-results/material-NN.json`',
				'',
				'4) 全部跑完，回报：加工了几条素材、产出几个选题、几个达到优秀线。',
				'',
				'**硬要求**：',
				'· 同一素材的两个选题方向必须不同——读起来一个调性就是没做到差异化，重写。',
				'· 读者三问要具体到内心独白，不要「想了解」这种空话。',
				'· **标题按 10 条公式写**（指令里有完整表格），每条标题标明用的是哪一条。',
				'  硬禁：抽象词收尾（本质/格局/心态/算过账）、「不是X是Y」结论式、三个以上并列、空问句、',
				'  数字含混（多个/一系列/若干）、承诺了给不出的清单、编造数据、重词（震惊/重磅/炸裂）。',
				'  主标题 18–32 字，具体对象或数字放前 16 字。',
				'· 不及格（情绪<3 且 受众<3）的选题不要提交。',
				'· 不要顺手建草稿——写作技能由用户在创作配置里手选。'
			].join('\n')
		}

		function analysisPrompt(focus) {
			if (!focus || !focus.id) return ANALYSIS_PROMPT

			// 用户在「生成选题」弹窗里填的东西，必须一路传到底。
			// 以前只有赛道生效，数量只当备注印一行，角度/排除/观点完全没接线。
			const p = (focus.preset || {})
			const per = Math.max(1, Math.min(6, parseInt(p.count, 10) || 2))
			const extra = []

			extra.push('【本轮指定】用户刚点的是 job #' + focus.id + '《' + (focus.title || '') + '》。')
			extra.push('请先跑 `topic-pipeline.py --job ' + focus.id +
				' --per ' + per + '` 拿到加工指令，优先完成这一条。')
			extra.push('**这条素材出 ' + per + ' 个选题**（用户指定的数量，不要多也不要少）。')

			if (p.angle) {
				extra.push('用户填的角度倾向（选题必须落在这个范围里）：' + p.angle)
			}
			if (p.viewpoint) {
				extra.push('用户填的个人观点（选题的立场必须从这句话长出来）：' + p.viewpoint)
			}
			if (p.exclude) {
				extra.push('用户填的排除项（一律不许出现）：' + p.exclude)
			}

			extra.push('若还有余量（本次上限 2 条素材），再按 id 倒序取其它 pending。')

			return ANALYSIS_PROMPT + '\n\n' + extra.join('\n')
		}

		// ── 创作骨架（本项目唯一流程真源）────────────────────────────
		// 为什么由本项目定义而不交给 SKILL.md：三个技能的步骤数不同，
		// 但阶段本质同一套；且「吃透素材→定角度→出骨架」在多数技能里是隐含的，
		// 不写成步骤 Agent 就会跳过。骨架稳定，skills 会换，所以是 skills 适配骨架。
		//
		// 每个阶段都要求回写产物，不允许「一口气吐全文」——那样无法验证是否真的走了流程。
		// ── 小标题规范（本项目唯一口径，优先级高于任何 SKILL.md）─────────
		// 为什么由项目定而不交给技能：实测 20 篇草稿发现，格式随技能变化——
		// 长文技能明令不加小标题，娱乐套件明令用「一、二、三」序号。
		// 序号零信息量、是纸媒习惯，公众号读者扫标题时拿不到任何东西。
		//
		// 判据不是风格，是**读者要不要跳读**。小标题唯一的作用是帮读者定位。
		const HEADING_RULES = {
			// 该不该加：按顺序判断，命中即停。
			// 2026-11-07 修：原来的「1000-2500 字看板块」是个模糊判据，
			// 实测 aws 版(1017字4个) 和长文版(1469字0个) 都落进这个区间，
			// 一个加了一个没加，两边都能自称合规。改成可数的段落数。
			when: [
				'① 数正文段落：超过 25 段就必须加（段落多说明信息密度高，读者需要定位）。',
				'② 段落 ≤ 25 但正文有 3 个以上彼此独立的板块，也要加。',
				'③ 板块少于 2 个，不加。',
				'④ 全文 < 1000 字一律不加（太短，加了显碎）。',
				'⑤ 判完之后再看：加完每节不足 300 字，说明切太碎，合并后按实际数量加。',
			],
			// 该怎么写：**前提是先判定为「要加」**。
			// 2026-11-08 改：原来这里直接写「数量 3-5 个」，而 khazix-writer 明令禁小标题。
			// 两条同时出现在 prompt 里，Agent 每次要现场裁决谁优先。
			// 改成条件式后：先判要不要加（按上面的 when 规则），
			// 判为不加就一个都不要，判为要加才有下面的数量要求。
			how: [
				'（以下只在判定为「要加」时适用。判为不加时，一个都不要加。）',
				'数量 3-5 个。少于 3 个说明本不该加；多于 5 个说明该合并板块。',
				'每条 ≤ 15 字，手机一行放得下。',
				'给信息不给结论：说这段讲什么，不说所以怎样。',
				'不用「一、二、三」「第一、第二」这类序号，序号不承载信息。',
				'只用 H2，不用 H3，不用分割线。',
			],
			examples: {
				good: ['同一个晚上的另一场球', '缺口在哪', '一个家庭拿走两块金牌', '她带着两块金牌走进决赛',
				       '他这一拉，拉的是拉链，收的是体面'],
				// 后两类是 2026-11-30 补的：占位词（位置/写作动作）和口语化占位。
				// 实测 #9053、#9058 两篇都栽在这上面 —— 小标题写成「开头」「回扣」「说到底」，
				// 读者光看目录完全不知道这节讲什么，等于小标题白加。
				bad: ['一', '二', '第三章', '日本队已经追上中国队了（提前剧透结论）',
				      '从兄妹两人的不同处境看中日乒乓对抗结构的变化（超 15 字）',
				      '开头 / 结尾 / 落点 / 回扣 / 引入 / 过渡 / 总述 / 归纳 / 例1（位置词，不承载内容）',
				      '说到底 / 说句实在的 / 话又说回来（口语版占位，同样不告诉读者讲什么）'],
			},
		}

		/** 把 HEADING_RULES 渲染成指令文本。 */
		function headingRulesText() {
			return '【小标题规范 · 优先级高于任何 SKILL.md】\n' +
				'小标题的唯一作用是帮读者定位，所以判据是「读者要不要跳读」，不是文风。\n' +
				'**先判要不要加，再谈加几个。判为不加就一个都不加**（技能明令禁小标题时同样不加）。\n\n' +
				'**什么时候加**（按顺序判断，命中即停）\n' +
				HEADING_RULES.when.map((x) => '  ' + x).join('\n') + '\n\n' +
				'**加的话怎么写**\n' +
				HEADING_RULES.how.map((x) => '  · ' + x).join('\n') + '\n\n' +
				'**好例子**：' + HEADING_RULES.examples.good.join('　') + '\n' +
				'**坏例子**：' + HEADING_RULES.examples.bad.join('　') + '\n\n' +
				'判定为「不加」时，板块之间用口语转场句衔接（如「说回来」「还有个事」），不要硬断。'
		}

		// ── 结构工程（2026-11-08 立，2026-11-19 重构）──────────────────────
		// 为什么放骨架不放风格：风格管语言层（句式/节奏/用词），结构管信息层
		// （先给什么、哪里留悬念、每段承担什么功能）。同一个结构用不同风格写
		// 出来完全不同，所以结构是跨风格通用的，塞进风格库会重复写。
		//
		// 教程核心：结构不是总分总/三段式模板，是对读者注意力的控制。
		// 注意力是一条有起伏的曲线，不是水平线。问题是「读者读到哪里」。
		// BEGIN SHARED WRITING
		const STRUCTURE_RULES = {
			story: '故事→观点。用有记录的行动、转折和后果推进，判断从事件中得出。',
			problem: '问题→拆解答案。说明问题和前提，逐层给出可核对的答案。',
			counter: '现象→反直觉判断。识别真实预期，给出相反证据，解释落差。',
			list: '逐条清单→归纳。按同一口径分条，每条独立可用，交代如何选择。',
			timeline: '时间线→落点。用改变局面的事实串联节点，区分先后与因果。',
			contrast: '对比→分栏。在相同条件下比较对象，解释差异对谁有影响。',
		}

		function structureRulesText(picked) {
			const rules = Object.hasOwn(STRUCTURE_RULES, picked) ? [STRUCTURE_RULES[picked]] : Object.values(STRUCTURE_RULES)
			return '【结构】按类型承诺与材料组织全文，观点位置、钩子和段数服从内容。\n' + rules.join('\n')
		}

		// 2026-11-23 改：从单行摘要扩成完整定义（含篇幅区间 / 骨架 / 陷阱）。
		// 原来写作指令里格言式只剩一句话，「不许有具体细节」这条最反直觉的约束
		// 没传过去，写手按常识写（带细节带例子），到 check-moyu 才被打回。
		// 数据源与 topic-pipeline.py 的 ARTICLE_FORMS 一致，改这里要同步改那边。
		const ARTICLE_FORMS = {
			辟谣式: { s: '辨清真实流传的说法，给出反证、正确理解和适用范围。', w: '800-1500', k: '你以为的A → 其实是B → 为什么A不成立 → 正确的做法', t: '' },
			判断式: { s: '提出具体判断，用事实和理由支撑，交代成立条件。', w: '600-1200', k: '一句断语 → 例1 → 例2 → 例3 → 回扣断语', t: '' },
			实测式: { s: '根据真实测试记录交代测试者、条件、操作、结果和局限。', w: '1500-2500', k: '为什么试 → 怎么试的（具体步骤）→ 结果（带数字）→ 我的判断', t: '' },
			故事式: { s: '用可追溯的行动、转折和后果交代一个人的经历。', w: '1500-3000', k: '具体场景 → 发生了什么 → 转折 → 落点（观点从故事里长出来）', t: '' },
			清单式: { s: '按共同标准整理互不重复、可以独立使用的条目。', w: '1000-2000', k: '总述（为什么值得看）→ 条目（每条独立完整）→ 归纳（连起来说明什么）', t: '' },
			共鸣式: { s: '用有依据的处境和细节写准一种感受，给读者理解空间。', w: '500-1200', k: '一个场景 → 一个细节 → 留白（不解释、不总结）', t: '' },
			介绍型: { s: '讲清对象解决什么需要、怎样使用、有什么代价、适合谁。', w: '1500-2500', k: '具体的人遇到具体的麻烦 → 这东西是什么 → 怎么解决的 → 代价和门槛 → 适合谁', t: '最容易写成说明书：罗列功能、参数、模块。判断标准——全文有没有一个具体的人在做事？没有就是说明书。' },
			教程型: { s: '给出前提与可执行步骤，说明每一步怎样判断成功或纠错。', w: '1200-2500', k: '做完能得到什么 → 前置条件 → 步骤（带判断标准）→ 最容易错的一步 → 怎么知道做对了', t: '最容易写成目录：每步都没有判断标准。判断标准——读者照着做，中途卡住时知道怎么判断自己做对没有吗？' },
			格言式: { s: '以简短独立的判断点明行为与后果，删去同义反复和空泛训诫。', w: '240-1000', k: '总起 → 分条3-5条（行为→后果→格言）→ 结尾排比+祝愿', t: '一旦开始解释「为什么」就崩了。全文出现具体人名、时间、地点、数字就是写错了。这个类型故意不要细节：给判决，不给证据。' },
		}

		function articleFormText(form) {
			if (!Object.hasOwn(ARTICLE_FORMS, form)) return ''
			const f = ARTICLE_FORMS[form]
			let t = '【类型承诺 · ' + form + '】' + f.s + '\n篇幅区间：' + f.w + ' 字\n骨架：' + f.k
			if (f.t) t += '\n⚠️ 陷阱：' + f.t
			return t
		}

		const SKELETON_STAGES = [
			{ k: 'load', name: '① 准备', do: '读齐指定草稿、选题、用户要求、素材和风格，沿用已定类型、角度与骨架。' },
			{ k: 'digest', name: '② 审素材', do: '区分可核事实、来源归属、作者亲历、推断与缺口。核对原话、数字、单位、时间和因果。缺依据则查证、缩小范围或删去。' },
			{ k: 'angle', name: '③ 定承诺', do: '一句话说清读者读完能得到什么，哪些材料可以兑现。观点稿定判断，其他稿按所选类型定成果。无类型时按材料选定本篇类型，以 set-draft 的 configJson 将类型和承诺合并写回当前完整配置，供续写与审稿读取。' },
			{ k: 'outline', name: '④ 出骨架', do: '已有骨架（用户手填或选题大纲）就照走：结构不动、不增删节点，只在节内微调写法与事实分配。唯一例外：审素材后发现某节的事实完全撑不起（素材里没有对应内容）时，可合并或删除该节，但须在交付简报中说明原因。**heading 必须改写成实内容**：骨架里若带着「开头/结尾/落点/回扣/引入/过渡/总述/归纳/例1」这类位置词，一律换成该节真正要讲的那件事（落在一个具体的人、事、数字或判断上）；口语化的「说到底」「说句实在的」也算占位，同样要换。读者光看小标题就该知道这节讲什么。没有骨架时，按「一个论点 = 一节」生成：节数 = 这篇有几个独立论点/做法，默认 3-4 节、最多 5 节（清单体可超，按条目数），每节写透不注水、两节不讲同一件事，且结构服从已定类型（结构对齐 type、角度对齐 direction）；heading 同样遵守上面这条（不写位置词）。生成后以 set-draft 的 configJson 把骨架写回，供写正文与审稿沿用。' },
			{ k: 'write', name: '⑤ 写正文', do: '按骨架一次写出完整正文。开头进入具体问题，中段持续增加信息或推进事件，结尾兑现承诺。写作者亲历须有其明确提供的记录，转述保留归属。假设推算标明输入、算法和限度，数字复算。**大白话是底色，引用是点缀**：正文用大白话、口头语、允许跳跃；人生感悟/共情/故事类在需要撑厚度的段落插一句老话/俗语/名著/名言（承接该段主题），引完立刻落回自己的大白话，金句一两处就够、不堆。' },
			{ k: 'check', name: '⑥ 审改', do: '逐项核对类型承诺、读者收益、事实出处、亲历归属、计算、段落推进和风格。**先把字数数一遍**：与目标字数差超过 10%（尤其偏短）时，回到最薄的节补具体场景/动作/例子，不要靠拉长句子凑；补完再谈风格。**风格权重最高**，但别抠数字指标——像人说话那样过一遍：大白话是底色，口头语、偶尔跳跃、长短句；金句/引用只留一两处（承接主题的），别满篇对仗堆砌。事实和观点不动。定位原句，补证、改写、合并或删除，再按改后正文复查。检查清单、检索和修改日志留在内部。' },
			{ k: 'retitle', name: '⑦ 复核标题', do: '对照改后正文核原标题的对象、范围和承诺。已有合格标题就沿用；只有主题或标题失配时，从正文拟三个不同切口的候选。**候选同样受标题硬禁约束**：不抽象词收尾、不「不是X是Y」结论式、不三个以上并列、不空问句、数字不含混（多个/一系列）、不承诺正文给不出的清单、不编数据、不用震惊/重磅/炸裂；主标题 18–32 字，具体对象或数字放前 16 字。先将审改后的 draft.md 落盘，并用 set-draft 写回本篇 path，再用草稿 API save-draft-titles 的 candidates 数组保存各候选对象（含 title）。兼容调用 set-draft 时使用 retitle 数组，省略顶层 title，保留 drafts.title 供用户选择。' },
			{ k: 'deliver', name: '⑧ 交付', do: '复核标题后落盘改好的 draft.md。**接着必须 `set-draft` 回写：status（实际阶段）、words（正文汉字数）、digest、path（草稿目录），有关联时带 topicId。**回写成功才算这篇交付完成——只落盘不回写，界面会一直停在「尚未收到写作进度」，用户以为稿子没写。简报成稿位置、标题复核结果及影响采用的材料缺口。' },
		]

		function skeletonText(mode, skillName) {
			const skill = WRITING_SKILLS.find((item) => item.name === skillName)
			const covers = (skill && skill.covers) || []
			const stages = SKELETON_STAGES.map((stage) => stage.name + (covers.includes(stage.k) ? '（沿用技能做法）' : '') + '：' + stage.do)
			if (mode !== 'write') return stages.join('\n')
			const execution = cfgBool('confirmSkeleton', false)
				? '已开启骨架确认。已有骨架（用户手填或选题大纲）照走，否则仅在骨架完成时确认一次，确认后连续写至交付。'
				: '默认一次成稿，各阶段在内部连续完成，交付改后正文。'
			return ['【创作八阶段】', execution, ...stages,
				// 2026-11-30：原来这里是一句简版（「小标题只用于定位独立板块…」），
				// 而完整的 HEADING_RULES / headingRulesText() 定义在别处**从没被调用过** ——
				// 规则写了不生效，实测 #9053/#9058 两篇小标题都写成「开头」「回扣」「说到底」。
				// 现在直接引用那份完整规范（含何时加、怎么写、好例坏例）。
				headingRulesText()].join('\n\n')
		}

		function writingPrompt(focus) {
			if (!focus || !focus.id) return WRITING_PROMPT + '\n\n' + skeletonText('write')
			let t = (focus.publishAccount ? '【指定账号发布】' : WRITING_PROMPT) + '\n\n【本轮指定】draft #' + focus.id + '《' + (focus.title || '') + '》'
			if (focus.from) t += '，当前阶段 ' + (DRAFT_LABEL[focus.from] || focus.from)
			t += focus.publishAccount
				? '。本轮是用户明确发起的指定账号发布任务，核实稿件状态、排版和配图后按所选发布方式处理。'
				: '。本轮只处理创作。从当前状态继续，写作、打磨、审稿和排版分别回写实际状态。自动推进到 formatted 停止，配图及发布由用户手动发起。'
			t += '。用 api list-drafts / set-draft 操作，完成后回写。'
			// topic_id 必须随指令带过去：之前一直是 None，导致 check-topic-align
			// 每次都报「数据层没有关联选题，跳过」——最重要的一道检查从没跑过。
			if (focus.topicId) {
				t += '\n**关联选题：topic #' + focus.topicId + '——set-draft 回写时必须带 topicId，不能留空。**'
			}

			// 时效复核（2026-11-23 加）：热榜选题有时效窗口，选题库里躺久了事件可能反转。
			// 判据：score_window ≤ 2（时效窗口短）且选题创建距今超过 24 小时。
			// 满足就要求动笔前先重搜一次素材标题，对比事实表再决定写不写。
			// 不满足（长青选题 / 刚建的选题）则整段不出，不占篇幅。
			if (focus.topicWindow !== undefined && focus.topicWindow !== null
					&& Number(focus.topicWindow) <= 2 && focus.topicCreatedAt) {
				const created = new Date(String(focus.topicCreatedAt).replace(' ', 'T'))
				const ageH = (Date.now() - created.getTime()) / 36e5
				if (ageH > 24) {
					t += '\n\n**【时效复核】本篇选题时效窗口短（score_window=' + focus.topicWindow
						+ '），且创建于 ' + focus.topicCreatedAt + '（距今约 ' + Math.round(ageH)
						+ ' 小时）。动笔前先用 web_search 重搜一次素材标题，对比参考素材里的事实：'
						+ '\n· 有新事实 → 更新事实表，在简报里说明更新了什么'
						+ '\n· 事件已反转 → 停止写作，回写 status=queued 并在 note 里说明原因'
						+ '\n· 无变化 → 继续按原素材写'
				}
			}

			// 发布到指定公众号（2026-11-20 加）
			//
			// 为什么要显式传：设置里最多配 5 个公众号，
			// 之前指令不说是哪个号，Agent 只能猜第一个，多号用户没法指定。
			// 选号在前端弹框完成，这里只负责把结果带进指令。
			if (focus.publishAccount) {
				const pa = focus.publishAccount
				t += '\n\n**【发布目标】公众号「' + pa.name + '」（账号 ' + pa.slot + '）**\n'
				t += '· 用 wechat' + pa.slot + 'AppId / wechat' + pa.slot + 'AppSecret 这组凭证发布，'
				t += '不要用别的账号的。\n'
				t += '· add-publish 回写时 account 字段填「' + pa.name + '」，'
				t += 'slot 是 ' + pa.slot + '。\n'
				t += '· 仅使用指定账号。先以真实配图运行 finalize.py（不带 --allow-placeholder），通过排版检查后按用户选定的方式调用发布技能。成功后用 add-publish 记录，入草稿箱回写 draftbox，实际群发才回写 published。'
				return t
			}

			// 创作配置：用户在「创作配置」里填的东西必须原样送达 Agent。
			// 这些内容也存在 drafts 表里（theme/materials/requirement/config_json），
			// 但 Agent 收到的是对话指令，不写进指令它就会漏看。
			const cfg = []
			if (focus.skill) {
				cfg.push('**写作技能（用户手选，不要再按赛道换）**：' + focus.skill +
					(focus.skillClass ? '（' + focus.skillClass + ' 类）' : ''))
			}
			// 文章类型（2026-11-20 加）：选题阶段定的「怎么讲」，写作必须遵守
			if (focus.articleForm) {
				const ft = articleFormText(focus.articleForm)
				if (ft) cfg.push(ft)
			}
			if (focus.theme) cfg.push('**主题**：' + focus.theme)
			if (focus.words) {
				// 字数原来是软约束（只说「约 N 字」），实测写出来只有目标的 60%
				// （#9059：目标 1560、实际 941，六节全部偏短，最少的一节只到 41%）。
				// 改成带下限的硬约束，并明确「按骨架每节的字数分配写」——
				// 因为偏短的真正原因不是总量没概念，而是逐节省着写。
				cfg.push('**目标字数**：' + focus.words + ' 字（允许 ±10%，即不少于 '
					+ Math.round(focus.words * 0.9) + ' 字）。'
					+ '\n　**按骨架里每节的「约 N 字」逐节写够**，不要平均缩水：'
					+ '某一节写短了，就在那一节补具体场景、动作或例子，不要靠拉长句子凑数。'
					+ '\n　写完先数一遍总字数；不够下限就回到最薄的那几节补内容，补完再交付。')
			}
			// 读者是谁 + 作者站位（2026-11-27 加）。
			// 这两项决定「像谁在说话」：同一篇文章，作者站专家位就是教程，
			// 站同类位才是共情。写稿时必须知道，否则会默认按「我来教你」写。
			if (focus.readerWho) {
				cfg.push('**读者是谁**：' + focus.readerWho +
					'\n　（按这个身份选例子、选口吻。他要能边读边说「这不就是我」。）')
			}
			if (focus.authorRole) {
				cfg.push('**作者站位**：' + focus.authorRole +
					'\n　（站在读者身边说话，不要站到终点往回教。不假装无知，但也不居高临下。）')
			}
			if (focus.readerPromise) cfg.push('**读者承诺**：' + focus.readerPromise)
			if (focus.direction) {
				// 方向不能只传名字（2026-11-30 改）：选题阶段定的是「从这个角度看」，
				// 但「这个角度必须兑现成什么样」只写在选题库里，写稿这边原先拿不到，
				// 于是写出来跟别的方向没差别。这里把兑现要求一起带上。
				let line = '**选题方向**：' + focus.direction
				const must = DIRECTION_MUST[String(focus.direction || '').trim()]
				if (must) line += '\n　**这个方向必须兑现**：' + must
				cfg.push(line)
			}
			if (focus.formReason) cfg.push('**类型选择依据**：' + focus.formReason)
			if (focus.titleSource) cfg.push('**原标题来源**：' + focus.titleSource)
			if (focus.thesis) {
				// 名字统一叫「你的立场」（2026-12-01）：原来叫「中心判断或创作承诺」，
				// 用户看不懂，而且指令里这个词跟卡兹克那套术语重复，容易被当成别的东西。
				cfg.push('**你的立场**（作者对这件事的判断，正文要立得住它）：' + focus.thesis)
			}
			if (focus.requirement) {
				cfg.push('**用户填写的创作要求**：' + focus.requirement)
			}
			if (focus.skeleton) {
				// 骨架可能来自两个地方：用户手填，或选题阶段生成的大纲（outline_json）。
				// 不管哪个来源，到了写稿这里都是「已定骨架」，沿用而不是重新搭。
				// 措辞不再写死「用户已填」，避免选题大纲兜底时误导 Agent 以为被用户改过。
				cfg.push('**文章骨架（沿用，可微调节内写法，不要推翻结构、不要增删节点）**：\n' + focus.skeleton)
			}
			if (focus.materials) {
				cfg.push('**参考素材**（选题蒸馏段或用户粘贴的正文，是最主要的事实来源）：\n' + focus.materials)
			}
			if (cfg.length) {
				t += '\n\n【创作配置】\n' + cfg.join('\n')
				t += '\n\n若库里 theme/materials/requirement 与本段不一致，以本段为准；' +
					'缺素材时不要凭空写事实，宁可标出缺什么。'

			}
			t += '\n\n【证据与亲历】事实必须可追溯，推断说明依据和限度。第一人称观点可以基于公开材料，第一人称行动、对话、场景及实测必须来自作者明确提供的真实记录。缺少亲历改用有出处的转述或资料分析。'
			t += '\n\n' + skeletonText('write', focus.skill)

			// ── 结构工程：六种结构 + 三字诀，同样优先级高于技能 ──
			// 核心：结构不是格式，是对注意力的控制。
			t += '\n\n' + structureRulesText(focus.structureType)

			// ── 创作风格：整份 Markdown 原样送达 ──
			// 这是风格真正生效的唯一通道。以前只把一个短代号存进 DB 却没进指令，
			// 所以界面上选了风格也不影响出稿——现在把全文带上。
			//
			// 为什么放在【创作配置】之后单独一段、且用更强的措辞：
			// 风格是一份完整的写作提示词，它可能和 skill 的默认规则冲突
			// （比如 skill 要求加小标题，风格明令禁止）。必须让 Agent 知道
			// 「这份风格对本篇有最高优先级」，否则它会被 skill 的硬规则盖掉。
			if (focus.styleBody) {
				t += '\n\n【写作风格】' + (focus.styleName || '自定义') + ' ' + (focus.styleCode || '') + '\n' +
					'语气、用词和节奏遵从所选风格。事实边界、类型承诺及八阶段优先。范文仅供理解表达，不复制其中的经历、身份或署名。\n' +
					'--- 风格正文开始 ---\n' + focus.styleBody + '\n--- 风格正文结束 ---'
			}
			return t
		}
		// END SHARED WRITING

		// 投递目标的默认规则是「最近活跃的会话」。
		// 早先这里有个 TARGET_SESSION_TITLE='Agent-公众号'，想在用户没配的时候
		// 按标题锚定专用会话 —— 但标题匹配从来没生效过（见 sessionTitle 注释），
		// 而且用户要的规则本来就是「没配就用最近活跃的」。猜标题是多余的一层，
		// 猜错了会把指令投到用户没预期的会话上，所以整个去掉。

		/**
		 * 从会话对象里取标题。
		 *
		 * 2026-11-17 修：`session.list` 返回的每一项里**没有顶层 title**，
		 * 标题在 `projections.values.title`（wire schema 见
		 * dsh-api-session-controller/lib/typert.remote-client.js:785）。
		 * 老代码只读 `s.title`，永远拿到空串，于是：
		 *   ① 精确匹配必然失败 → ② 包含匹配必然失败 → ③ 必然「退回最近更新」。
		 * 这就是用户抱怨「以最近聊过的会话触发、范围是整个 DSH」的真正原因 ——
		 * 不是没写匹配逻辑，是匹配逻辑从来没生效过。
		 * 顶层字段也留着兜底：不同版本/不同来源可能把它平铺出来。
		 */
		function sessionTitle(s) {
			if (!s) return ''
			const flat = s.title || s.name || s.label || s.subject
			if (flat) return String(flat).trim()
			const pv = s.projections && s.projections.values
			if (pv && pv.title) return String(pv.title).trim()
			return ''
		}

		/** 会话是否正在跑。字段名各家不一，全都试一遍，认不出就当没在跑。 */
		function sessionBusy(s) {
			if (!s) return false
			const v = s.running ?? s.busy ?? s.streaming ?? s.inFlight ?? s.active
			if (v === true) return true
			const st = String(s.status || s.state || '').toLowerCase()
			return st === 'running' || st === 'streaming' || st === 'busy' || st === 'working'
		}

		/**
		 * 解析「这次指令到底投给哪个会话」。
		 *
		 * 规则（2026-11-17 按用户需求定稿）：
		 *   ① 设置面板里配了指定会话 → 就用它
		 *   ② 没配 → 用最近活跃的会话（兜底，不硬失败）
		 *
		 * 注意这里**不再按标题猜**。老代码有个 TARGET_SESSION_TITLE='Agent-公众号'，
		 * 想在没配的时候按标题找那个会话，但那个匹配从来没生效过（见 sessionTitle 的注释），
		 * 而用户真正要的规则本来就是「没配就用最近活跃的」—— 猜标题是多余的一层，
		 * 猜错了还会把指令投到一个用户没预期的会话上。所以直接去掉。
		 */
		function resolveTargetSession(items, wantId) {
			const list = (items || []).filter((s) => s && s.origin !== 'subagent' && s.blank !== true)
			const id = String(wantId || '').trim()
			// ① 用户配了就用配的（配的会话被删了就落到 ②）
			if (id) {
				const hit = list.find((s) => String(s.sessionId) === id)
				if (hit) {
					return { target: hit, how: '设置里指定的会话', title: sessionTitle(hit) || String(hit.sessionId).slice(0, 8) }
				}
			}
			// ② 没配（或配的已失效）→ 最近活跃
			const sorted = list.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
			const newest = sorted[0] || null
			if (!newest) return null
			return {
				target: newest,
				how: id ? '设置的会话已不存在，改用最近活跃' : '最近活跃会话',
				title: sessionTitle(newest) || String(newest.sessionId).slice(0, 8)
			}
		}

		/**
		 * 算出「用户配置的会话 ID」。没配返回空串 —— 空 = 走最近活跃。
		 * preferredTitle 保留形参是为了兼容老调用点，现在不再按标题找。
		 */
		function resolveTargetWish(preferredTitle) {
			let wantId = ''
			try {
				const cfgId = cfgStr('targetSessionId', '')
				if (cfgId) wantId = cfgId
			} catch (err) { /* 设置没读到就往下走 */ }
			if (!wantId && preferredTitle) {
				// 老调用点可能传了标题：当作一次精确标题匹配的补充，
				// 匹配不上就当没配（走最近活跃），绝不猜。
				return { wantId: '', want: String(preferredTitle).trim() }
			}
			return { wantId: wantId, want: '' }
		}

		async function triggerAgent(remote, log, text, preferredTitle) {
			if (!remote || !remote.session || typeof remote.session.list !== 'function') {
				throw new Error('remote.session 不可用')
			}
			const listed = await remote.session.list({})
			if (listed && listed.ok === false) {
				throw new Error('session.list 失败：' + JSON.stringify(listed.error))
			}
			const items = ((listed && listed.value && listed.value.items) || [])
				.filter((s) => s && s.origin !== 'subagent' && s.blank !== true)

			const wish = resolveTargetWish(preferredTitle)
			// preferredTitle 精确命中（仅老调用点会走到）
			let got = null
			if (!wish.wantId && wish.want) {
				const hit = items.find((s) => sessionTitle(s) === wish.want)
				if (hit) got = { target: hit, how: '调用方指定', title: sessionTitle(hit) || String(hit.sessionId).slice(0, 8) }
			}
			if (!got) got = resolveTargetSession(items, wish.wantId)
			if (!got) throw new Error('找不到可用会话')
			const target = got.target
			const how = got.how
			if (log) log('投递目标：' + got.title + '　（' + how + '）')

			// 冷却只在「目标会话确实在跑」时才生效。
			// 用户手工停止后，会话不再 running，此时不该拦——那一轮已经结束了。
			const busy = sessionBusy(target)
			if (busy && Date.now() - lastTriggerAt < TRIGGER_COOLDOWN_MS) {
				const left = Math.ceil((TRIGGER_COOLDOWN_MS - (Date.now() - lastTriggerAt)) / 1000)
				throw new Error('COOLDOWN:' + left)
			}

			const requestId = 'wb-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8)
			let tz
			try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone } catch (err) { tz = undefined }
			const sent = await remote.session.prompt({
				requestId,
				sessionId: target.sessionId,
				mode: 'queue',                       // 排队，不打断你正在说的话
				content: [{ type: 'text', text: text }],
				clientTimeZone: tz
			})
			if (sent && sent.ok === false) {
				throw new Error('session.prompt 失败：' + JSON.stringify(sent.error))
			}
			lastTriggerAt = Date.now()
			if (log) log('已投递分析指令到会话 ' + String(target.sessionId).slice(0, 8) + '…')
			return sent && sent.value
		}

		// ── 每日热榜的本地归档（7 天滚动） ──
		const MAT_STORE_KEY = 'dsh-workbench:gzh:materials'
		function loadMaterialArchive() {
			const embedded = MATERIALS || { byDate: {}, dates: [], platforms: [] }
			let local = null
			try {
				const raw = window.localStorage.getItem(MAT_STORE_KEY)
				local = raw ? JSON.parse(raw) : null
			} catch (err) { local = null }
			if (!local || !local.byDate || (embedded.fetchedAt || '') > (local.fetchedAt || '')) {
				saveMaterialArchive(embedded)
				return embedded
			}
			return local
		}
		function saveMaterialArchive(arch) {
			try { window.localStorage.setItem(MAT_STORE_KEY, JSON.stringify(arch)) } catch (err) { /* 忽略 */ }
		}

		// 二级菜单的**分组**（2026-11-17 优化）。
		//
		// 原来 8 个 tab 一条平铺：找灵感(热榜/爆文库/选题库) · 创作 · 管内容(我的创作/发布管理)
		// · 配资源(风格库/技能包) —— 四类东西混在一行，越加越多就没地方放了。
		// 现在按「用户要干什么」收成 4 个主 Tab，其中两组带下拉子项。
		//
		// **两件不能省的事**：
		//   · `modules` 仍然是平铺的页面清单 —— 它是「有哪些页面」的唯一事实来源，
		//     下面渲染 view / 判断 mod 全靠它。菜单只是它的**展示分层**，不是第二份页面定义。
		//   · 子项仍然是可以直接 setMod 的独立页面，所以「我的创作」「发布管理」
		//     没被真的合并 —— 深链接、记忆位置、以前的用法全都不失效。
		const MENU = {
			gzh: [
				// 首页排第一，并且是默认落地页（2026-11-26）：
				// 它一屏给出「今天该干什么」，从这里再到创作台/创作库只要一跳。
				{ label: '首页', items: ['首页'] },
				// 创作台是主线动作（写稿）。首页负责「决定写什么」，
				// 已经定了写什么的时候直接进这里。
				{ label: '创作台', items: ['创作台'] },
				{ label: '找灵感', items: ['每日热榜', '资讯雷达', '爆文库', '选题库', '灵感笔记', '对标账号'] },
				{ label: '内容管理', items: ['我的创作', '发布管理'] },
				{ label: '资源库', items: ['风格库', '技能包'] }
			],
			image: [
				{ label: '漫图创作', items: ['漫图创作'] },
				// 我的创作放第二：出完图最常做的是回头看产出，
				// 资源库（风格/图型/色卡/角色）是「出图前挑素材」，属配置类，排后面。
				{ label: '我的创作', items: ['我的创作'] },
				{ label: '资源库', items: ['风格库', '图型库', '主色调', '角色资产库'] },
				{ label: '技能包', items: ['技能包'] }
				// 注意：**不要在这里加「设置」**。设置是 AppShell 顶部的一级 Tab，
				// 不属于任何子工作台；放进侧边栏会出现两个入口指向同一页。
				// 上一版为了「覆盖全部页面」加过，结果侧边栏多出一条无用项（实测反馈）。
			],
			skills: [{ label: '技能库', items: ['技能库'] }]
		}
		/** 取某个 app 的菜单；没配就退化成平铺（不会因为漏配一个 app 就不显示菜单）。 */
		function menuOf(app) {
			return MENU[app.key] || [{ label: app.label, items: app.modules }]
		}
		/**
		 * 按「模块清单」反推菜单分组。ImageStudio 拿到的是一份 modules 数组
		 * （props.modules），不是 app.key，所以按清单内容匹配一次。
		 * 匹配不上就平铺 —— 菜单是展示层，不能因为它匹配失败就把功能弄没了。
		 */
		function menuForModules(modules) {
			const list = Array.isArray(modules) ? modules : []
			for (const key of Object.keys(MENU)) {
				const groups = MENU[key]
				const flat = groups.reduce((a, g) => a.concat(g.items), [])
				// 用「命中数」而不是完全相等：模块清单可能因为版本差异多一项或少一项，
				// 要求一模一样会让菜单整体退化成平铺（看起来像样式没生效）。
				const hit = list.filter((m) => flat.indexOf(m) >= 0).length
				if (hit >= Math.min(list.length, flat.length) - 1 && hit >= 2) {
					// **兜底：清单里有、分组里没有的页面，追加一个分组挂上去**。
					// 少一个分组就等于把一个入口藏起来，而用户根本不知道去哪找。
					// 以后 MODULES 加一项也不会因为忘记改 MENU 而消失。
					const orphan = list.filter((m) => flat.indexOf(m) < 0)
					if (!orphan.length) return groups
					const out = groups.filter((g) => g.items.some((m) => list.indexOf(m) >= 0))
					out.push({ label: orphan.length === 1 ? orphan[0] : '其他', items: orphan })
					return out
				}
			}
			return [{ label: '全部', items: list }]
		}

		/**
		 * 二级导航（左侧边栏，2026-11-17 从顶部横条改过来）。
		 *
		 * 为什么改：顶部横条横向空间有限，8 个模块 + 下拉已经挤，再加就没地方了；
		 * 侧边栏是竖向的，模块名多长都放得下，还能用「分组小标题」把它们归类，
		 * 一眼看出哪几项是一类（找灵感 / 内容管理 / 资源库）。
		 *
		 * 顶部只留一级 Tab（公众号 / 绘图 / 技能库 / 设置），页面清爽很多。
		 *
		 * @param modules  本应用的模块清单（平铺，是页面来源的唯一事实）
		 * @param cur      当前页面
		 * @param go       切页
		 */
		// 侧边栏图标（线性、单色，跟随 currentColor）。
		// 用内联 SVG 而不是 emoji：emoji 带自己的颜色，在深浅主题下都突兀，
		// 而且不同平台字形差异大。16×16 线条图标和正文色调天然一致。
		const NAV_ICONS = {
			// 「灵感笔记」「对标账号」（2026-11-22 补）。
			// 这两项之前没登记，靠 navIcon 的兜底圆点显示 ——
			// 两个菜单长得一模一样，只能靠文字分辨。
			'灵感笔记': 'M9 2.6c.85 3.7 2.7 5.55 6.4 6.4-3.7.85-5.55 2.7-6.4 6.4-.85-3.7-2.7-5.55-6.4-6.4 3.7-.85 5.55-2.7 6.4-6.4z', // 星芒（灵感）
			// 两个人：「对标」= 拿别人的号当基准，两个人比一个人更贴切。
			// 注意不要用靶心/圆环：同一个侧栏里「选题库」和「风格库」都是圆形，
			// 15px 下三个圆摆在一起根本分不清。
			'对标账号': 'M6.5 4.6a2 2 0 100 4 2 2 0 000-4zM2.6 14.2c0-2.2 1.8-3.4 3.9-3.4s3.9 1.2 3.9 3.4'
				+ 'M12.6 5.2a1.6 1.6 0 100 3.2 1.6 1.6 0 000-3.2zM11.4 10.6c2.2-.4 4 .7 4 3.2',
			// 中心点单独一条 path（填色靠 fill）—— 和上面那条拼在一起
			// 会被同一个 stroke 规则描边，看不出实心。
			'每日热榜': 'M3 17V9M8 17V4M13 17v-6M16 17h2',           // 柱状图
			// 资讯雷达用「雷达波」：同心弧 + 中心点，和热榜的柱状图一眼区分得开。
			'资讯雷达': 'M9 9a1.6 1.6 0 100 3.2A1.6 1.6 0 009 9zM9 4.6a4.4 4.4 0 014.4 4.4M9 1.8a7.2 7.2 0 017.2 7.2',
			'爆文库': 'M4 5h12v10H4zM7 8h6M7 11h4',                    // 文档
			'选题库': 'M9 4a5 5 0 100 10A5 5 0 009 4zM9 7v2M9 11h.01', // 灯泡
			'创作台': 'M4 15l8-8 2 2-8 8H4v-2zM12 5l2 2',              // 笔
			'我的创作': 'M4 4h9l3 3v9H4zM7 9h6M7 12h4',                // 稿件
			'发布管理': 'M4 6h12M4 10h12M4 14h7',                      // 列表
			'风格库': 'M4 9a5 5 0 1010 0A5 5 0 004 9zM9 4v10',         // 调色
			'技能包': 'M4 6h12v8H4zM4 9h12',                           // 工具箱
			'漫图创作': 'M3 5h12v10H3zM3 12l3-3 3 3 2-2 4 4',          // 图片
			'图型库': 'M3 4h12v10H3zM6 7h2M6 10h6',                    // 版式
			'主色调': 'M4 9a5 5 0 1010 0A5 5 0 004 9z',                // 圆
			'角色资产库': 'M9 5a2 2 0 100 4 2 2 0 000-4zM5 15c0-2 2-3 4-3s4 1 4 3', // 人像
			'技能库': 'M4 5h12v10H4zM4 8h12M8 8v7',                    // 书
			// 首页用房子轮廓 + 门洞：侧栏里其余图标（柱状图/雷达/文档/灯泡）都是
			// 抽象符号，只有「首页」需要一个一眼认出的容器形状。
			// 屋顶是折线（M3 9l6-5 6 5），墙体接在屋檐两侧，门是竖长的矩形。
			'首页': 'M2.8 8.6L9 3.2l6.2 5.4M4.4 8.2v6.6h9.2V8.2M7.6 14.8v-3.6h2.8v3.6',
			'设置': 'M9 7a2 2 0 100 4 2 2 0 000-4zM9 3v2M9 13v2M3 9h2M13 9h2'
		}
		/** 没有专属图标的模块画一个圆点，保证左侧对齐不塌。 */
		function navIcon(name) {
			const d = NAV_ICONS[name]
			if (!d) {
				return h('svg', {
					width: 15, height: 15, viewBox: '0 0 18 18', fill: 'none',
					style: { flex: '0 0 auto', opacity: 0.75 }
				}, h('circle', { cx: 9, cy: 9, r: 2.2, fill: 'currentColor' }))
			}
			return h('svg', {
				width: 15, height: 15, viewBox: '0 0 18 18', fill: 'none',
				stroke: 'currentColor', strokeWidth: 1.5,
				strokeLinecap: 'round', strokeLinejoin: 'round',
				style: { flex: '0 0 auto' }
			}, h('path', { d }))
		}

		/**
		 * 二级导航（左侧边栏）。
		 *
		 * 层级怎么区分（2026-11-17 按参考产品重做，解决「看不出谁是标题谁是项」）：
		 *   · 分组标题：11px、很浅（opacity .5）、字重 600、上方留白 12px 拉开，
		 *     并且**不响应鼠标**（不能点、不出现手型）—— 一眼就知道它是标题。
		 *   · 子项：13px、有图标、行高更高、圆角按钮，右侧留选中竖条的位置。
		 *   · 选中：浅底 + 左侧 3px 竖条 + 加粗，比只换底色更容易一眼定位。
		 * 关键差别是**字号 + 图标 + 高度**三样都不一样，而不是只靠深浅。
		 */
		function renderSideNav(modules, cur, go) {
			const groups = menuForModules(modules)
			// 只有一组（技能库这种单页）就不出分组标题，免得出现「技能库 / 技能库」
			const showGroupTitle = groups.length > 1
			return groups.map((g, gi) => {
				// 分组名和它唯一的子项同名（如「创作台」组里只有「创作台」）：
				// 只渲染一层就够，否则侧边栏会连写两遍一样的字，看着像重复的 bug。
				const sameName = g.items.length === 1 && g.items[0] === g.label
				return h('div', { key: g.label, style: { marginTop: gi === 0 ? 0 : '10px' } },
					showGroupTitle && !sameName
						? h('div', {
							style: {
								// 分组标题：字号更小、更浅、字重 600、全大写间距感，
								// 上方还有一条极浅的横线把组与组切开 ——
								// 这三样加起来才和「13px + 图标 + 圆角按钮」的子项拉开距离。
								display: 'flex', alignItems: 'center', gap: '7px',
								padding: '0 10px 6px',
								fontSize: '11px', fontWeight: 600, letterSpacing: '0.02em',
								opacity: 0.5, whiteSpace: 'nowrap',
								userSelect: 'none', cursor: 'default'
							}
						},
							h('span', null, g.label),
							// 标题右侧拉一条渐隐细线，视觉上把这一组「收起来」
							gi === 0 ? null : h('span', {
								style: {
									flex: '1 1 auto', height: '1px', minWidth: '8px',
									background: 'currentColor', opacity: 0.35
								}
							}))
						: null,
					g.items.map((m) => {
						const on = cur === m
						return h('button', {
							key: m, type: 'button',
							style: {
								position: 'relative',
								display: 'flex', alignItems: 'center', gap: '9px',
								width: '100%', textAlign: 'left',
								padding: '8px 10px', marginBottom: '2px',
								borderRadius: '8px', border: 0, cursor: 'pointer',
								font: 'inherit', fontSize: '13px', whiteSpace: 'nowrap',
								overflow: 'hidden',
								background: on
									? 'color-mix(in srgb, var(--dsw-alias-label-primary) 10%, transparent)'
									: 'transparent',
								color: on
									? 'var(--dsw-alias-label-primary)'
									: 'var(--dsw-alias-label-secondary)',
								fontWeight: on ? 650 : 400
							},
							onMouseEnter: (ev) => {
								if (on) return
								ev.currentTarget.style.color = 'var(--dsw-alias-label-primary)'
								ev.currentTarget.style.background =
									'color-mix(in srgb, var(--dsw-alias-label-primary) 5%, transparent)'
							},
							onMouseLeave: (ev) => {
								if (on) return
								ev.currentTarget.style.color = 'var(--dsw-alias-label-secondary)'
								ev.currentTarget.style.background = 'transparent'
							},
							onClick: () => go(m)
						},
							// 左侧竖条：选中时才出现。绝对定位不占布局，
							// 所以图标和文字的左边框在所有状态下都对齐。
							on
								? h('span', {
									style: {
										position: 'absolute', left: 0, top: '50%',
										transform: 'translateY(-50%)',
										width: '3px', height: '16px', borderRadius: '2px',
										background: 'var(--dsw-alias-label-primary)'
									}
								})
								: null,
							navIcon(m),
							h('span', {
								style: { overflow: 'hidden', textOverflow: 'ellipsis' }
							}, sameName ? g.label : m))
					}))
			})
		}

		/**
		 * 二级菜单渲染（公众号与绘图工作台共用）。
		 *
		 * 抽出这一个函数是因为两边菜单长得一样、规则也一样；各写一遍必然漂移
		 * （改了一边忘了另一边，是这类菜单最常见的事故）。
		 *
		 * @param modules  本应用的模块清单（平铺，是页面来源的唯一事实）
		 * @param cur      当前页面
		 * @param go       切页
		 * @param open     当前展开的组名 / ''
		 * @param setOpen  设置展开的组名
		 */
		function renderModMenu(modules, cur, go, open, setOpen) {
			return menuForModules(modules).map((g) => {
				const inGroup = g.items.indexOf(cur) >= 0
				if (g.items.length === 1) {
					const m = g.items[0]
					return h('button', {
						key: g.label, type: 'button',
						style: Object.assign({}, S.tab, cur === m ? S.tabOn : S.tabOff),
						onClick: () => go(m)
					}, g.label)
				}
				return h('div', {
					key: g.label,
					// 悬停展开：进这块就开、离开就收。
					// 收起要延迟一点点，否则从按钮移到下拉的 4px 间隙里会闪一下关掉。
					onMouseEnter: () => setOpen(g.label),
					onMouseLeave: () => setOpen((c) => (c === g.label ? '' : c)),
					style: { position: 'relative' }
				},
					h('button', {
						type: 'button',
						style: Object.assign({}, S.tab,
							inGroup ? S.tabOn : S.tabOff,
							{ display: 'inline-flex', alignItems: 'center', gap: '5px' }),
						onClick: () => { go(g.items[0]); setOpen('') }
					},
						g.label,
						h('span', { style: { fontSize: '9px', opacity: 0.6 } }, '▾')),
					open === g.label
						? h('div', {
							style: {
								position: 'absolute', top: '100%', left: 0, zIndex: 30,
								// 顶上去一点盖住按钮与下拉之间那几像素，鼠标移过去不会掉出去
								marginTop: '2px', paddingTop: '4px',
								minWidth: '150px'
							}
						},
							h('div', {
								style: {
									padding: '5px', borderRadius: '10px',
									border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 22%, transparent)',
									background: 'var(--dsw-alias-bg-layer-1, #fff)',
									boxShadow: '0 12px 32px rgba(0,0,0,0.16)'
								}
							},
								g.items.map((m) => h('button', {
									key: m, type: 'button',
									style: {
										display: 'block', width: '100%', textAlign: 'left',
										padding: '7px 11px', borderRadius: '7px', border: 0,
										cursor: 'pointer', font: 'inherit', fontSize: '12.5px',
										whiteSpace: 'nowrap',
										background: cur === m
											? 'color-mix(in srgb, var(--dsw-alias-label-primary) 10%, transparent)'
											: 'transparent',
										color: cur === m
											? 'var(--dsw-alias-label-primary)'
											: 'var(--dsw-alias-label-secondary)',
										fontWeight: cur === m ? 650 : 400
									},
									onClick: () => { go(m); setOpen('') }
								}, m))))
						: null)
			})
		}

		// modules 的顺序**只有 [0] 有意义**：它是这个工作台默认打开的页面。
		// 侧边栏的展示顺序由 MENU 决定（见 renderSideNav），不是这个数组 ——
		// 两者分开是有意的：菜单要按「用户要干什么」分组（创作台/找灵感/内容管理/资源库），
		// 而数组是「有哪些页面」的清单，不该被展示顺序捆绑。
		// **改默认页时两处都要动**：MENU 的第一组 + 这里的 [0]。
		const APPS = [
			{ key: 'gzh', label: '公众号', glyph: '公', pack: 'gzh',
			  // 每日热榜和爆文库是**两个平级模块**，不是「素材库」里的两个页签：
			  // 热榜是当天的实时风向（天天变、7 个平台），爆文库是跨平台的存量爆款
			  // （按日期回溯、带封面和互动数）。混在一个页里用户找不到爆文库。
			  // [0] = 首页：打开工作台第一件事是「今天该干什么」，不是接着写某篇。
			  // 原来 [0] 是创作台（接着写稿），2026-11-26 改成首页。
			  modules: ['首页', '创作台', '每日热榜', '资讯雷达', '爆文库', '选题库', '灵感笔记', '对标账号', '我的创作', '发布管理', '风格库', '技能包'] },
			// 画廊的四个库**各自是独立模块**，不合并成一个带子切换的页：
			// 它们是四种不同的资产，合并会让人以为只做了第一个（第一版就踩了这个）。
			// 注：角色/道具/场景是「资产库」不是画廊，见下方 ASSET_MOD。
			{ key: 'image', label: '绘图', glyph: '图', pack: 'image',
			  modules: ['漫图创作', '风格库', '图型库', '主色调', '角色资产库', '我的创作', '技能包'] },
			{ key: 'skills', label: '技能库', glyph: '技', kind: 'registry', modules: ['技能库'] }
		]

		// 侧边栏上的那个唯一入口。DSH 的 sidebar.panellist 没有层级概念，
		// 三个子工作台只能靠这一个图标进去，内部再用标签切换。
		const APP_GROUP = { key: 'moyu', label: '墨鱼创作工作台', glyph: '墨', logo: true }

		// ── 侧边栏 LOGO（2026-11-18）──
		//
		// 为什么内联 SVG 字符串，而不是 <img src="...png">：
		//   · 侧边栏图标只有 18–26px，位图缩到这么小会糊；SVG 任意尺寸都锐利
		//   · 插件包里的 media/ 没有可访问的 URL —— 现有 /api/workbench/image-asset
		//     只开放 skill 和 workspace 两个根，读不到包内文件；
		//     为一张图标再开一条路由不值得
		//   · 矢量源码压完才 1.4KB，内联进代码比任何加载方式都简单可靠
		//
		// Plugin Manager 里那张大图标仍用 media/moyu-logo.png（见 package.json 的 ./icon）。
		const MOYU_LOGO_SVG =
			'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">' +
			'<path fill="#1A1A1A" d="M50 12C31 12 16 27 16 46C16 57 20 66 27 72L27 78C27 82 30 85 34 85' +
			'C38 85 41 82 41 78L41 74C44 76 47 77 50 77C53 77 56 76 59 74L59 78C59 82 62 85 66 85' +
			'C70 85 73 82 73 78L73 72C80 66 84 57 84 46C84 27 69 12 50 12Z"/>' +
			'<path fill="#3DBFA0" d="M50 20L57 27L50 34L43 27Z"/>' +
			'<path fill="#3DBFA0" d="M25 30L32 25L34 33L27 38Z"/>' +
			'<path fill="#3DBFA0" d="M75 30L68 25L66 33L73 38Z"/>' +
			'<ellipse cx="30" cy="62" rx="6" ry="4" fill="#F98F72"/>' +
			'<ellipse cx="70" cy="62" rx="6" ry="4" fill="#F98F72"/>' +
			'<ellipse cx="38" cy="50" rx="10" ry="11" fill="#FFFFFF"/>' +
			'<ellipse cx="62" cy="50" rx="10" ry="11" fill="#FFFFFF"/>' +
			'<path fill="#1A1A1A" d="M38 43C35 43 33 46 33 50C33 54 35 57 38 57C41 57 43 54 43 50C43 46 41 43 38 43Z' +
			'M62 43C59 43 57 46 57 50C57 54 59 57 62 57C65 57 67 54 67 50C67 46 65 43 62 43Z"/>' +
			'<ellipse cx="35" cy="47" rx="2.6" ry="3" fill="#FFFFFF"/>' +
			'<ellipse cx="59" cy="47" rx="2.6" ry="3" fill="#FFFFFF"/>' +
			'<path d="M46 62Q50 66 54 62" stroke="#FFFFFF" stroke-width="1.8" fill="none" stroke-linecap="round"/>' +
			'</svg>'
		/** 把 SVG 源码转成可直接塞进 img src 的 data URI（避免编码问题用了 encodeURIComponent） */
		const MOYU_LOGO_URI = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(MOYU_LOGO_SVG)

		// ── 右上角那只动的墨鱼（2026-11-18）──
		//
		// 为什么动画走 CSS 而不是 JS 定时器：
		//   · 纯装饰不该占主线程；定时器还会因为组件重渲染被重置，动画会抽
		//   · 项目里已有 @keyframes 先例（创作进度条的 dswWbPulse）
		//
		// 为什么触手要**各自动**、周期还错开：
		//   五条同步摆像机械臂，错开后才有活物感。这是原型阶段实测出来的，
		//   不是随手写的随机数 —— 2.2/2.6/3.0/2.4/2.8 秒，相邻两条至少差 0.2 秒。
		//
		// 部件必须**分层**：侧边栏那份 SVG 是扁平单路径，触手连成一片，动不了。
		// 所以这里单独一套：5 条触手 + 头部 + 眼睛各成一层。
		const MOYU_ANIM_CSS = `
@keyframes dswMoyuBob {
  0%, 100% { transform: translateY(0); }
  50%      { transform: translateY(-2px); }
}
@keyframes dswMoyuNod {
  0%, 100% { transform: rotate(-3deg) scale(1.06); }
  50%      { transform: rotate(3deg) scale(1.06); }
}
@keyframes dswMoyuSway {
  0%, 100% { transform: rotate(-4deg); }
  50%      { transform: rotate(4deg); }
}
@keyframes dswMoyuBlink {
  0%, 92%, 100% { transform: scaleY(1); }
  95%           { transform: scaleY(.08); }
}
.dsw-moyu {
  display: inline-block; cursor: pointer; transform-origin: 50% 100%;
  animation: dswMoyuBob 4s ease-in-out infinite;
}
.dsw-moyu:hover { animation: dswMoyuNod .9s ease-in-out infinite; }
.dsw-moyu .tn { transform-origin: 50% 0%; animation: dswMoyuSway 2.2s ease-in-out infinite; }
.dsw-moyu .tn2 { animation-duration: 2.6s; animation-delay: -.5s; }
.dsw-moyu .tn3 { animation-duration: 3s;   animation-delay: -1.1s; }
.dsw-moyu .tn4 { animation-duration: 2.4s; animation-delay: -.8s; }
.dsw-moyu .tn5 { animation-duration: 2.8s; animation-delay: -.3s; }
.dsw-moyu .eyelid { animation: dswMoyuBlink 6s infinite; transform-box: fill-box; }

/* ── 跳舞：进度条上「进行中」时用 ──
   整只左右扭 + 上下颠。两段动画叠加在同一个元素上做不到（animation 会互相覆盖），
   所以扭用外层、颠用 translateY 合进同一个 keyframes 里。 */
@keyframes dswMoyuDance {
  0%   { transform: translateY(0)     rotate(-7deg) scale(1); }
  25%  { transform: translateY(-3px)  rotate(0deg)  scale(1.04); }
  50%  { transform: translateY(0)     rotate(7deg)  scale(1); }
  75%  { transform: translateY(-3px)  rotate(0deg)  scale(1.04); }
  100% { transform: translateY(0)     rotate(-7deg) scale(1); }
}
.dsw-moyu-dance { animation: dswMoyuDance 1.15s ease-in-out infinite; transform-origin: 50% 100%; }
/* 跳舞时触手摆得更快、幅度更大，跟着节奏走 */
.dsw-moyu-dance .tn  { animation-duration: .9s; }
.dsw-moyu-dance .tn2 { animation-duration: 1.1s; }
.dsw-moyu-dance .tn3 { animation-duration: 1s; }
.dsw-moyu-dance .tn4 { animation-duration: 1.2s; }
.dsw-moyu-dance .tn5 { animation-duration: .95s; }
@keyframes dswMoyuSwayFast {
  0%, 100% { transform: rotate(-11deg); }
  50%      { transform: rotate(11deg); }
}
.dsw-moyu-dance .tn { animation-name: dswMoyuSwayFast; }
/* 疑似卡住：完全静止（连触手都不摆）—— 动了会让人误以为还在跑 */
.dsw-moyu-stale, .dsw-moyu-stale .tn, .dsw-moyu-stale .eyelid { animation: none !important; }

/* 系统开了「减少动态效果」就不动 —— 这类动画对前庭敏感人群是干扰 */
@media (prefers-reduced-motion: reduce) {
  .dsw-moyu, .dsw-moyu:hover, .dsw-moyu-dance,
  .dsw-moyu .tn, .dsw-moyu .eyelid { animation: none !important; }
}
`

		// ── 墨鱼的表情集 ──
		//
		// 形象沿用原 LOGO（黑色圆头 + 三个青菱形 + 粉腮红 + 触手），
		// **只换眼睛和嘴**。表情风格参考用户提供的那套 Q 版表情图，
		// 但整套 16 个没有全做 —— 进度条上只需要能表达「在干什么」的几个。
		//
		// 挑这 5 个的理由，按进度百分比切换：
		//   focused  专注   0%–35%   眼睛盯住、嘴抿成一条线 —— 刚开始干活
		//   happy    开心   35%–65%  弯眼笑 ------------------- 进展顺利
		//   star     得意   65%–99%  星星眼 ------------------- 快好了
		//   cheer    撒花   100%     闭眼笑 + 两侧小彩点 -------- 完成
		//   sleep    趴着   stale    闭眼 + zzz --------------- 卡住了
		//
		// 每个表情只描述「眼睛 + 嘴 + 附加装饰」，头部/菱形/腮红/触手共用一份 ——
		// 这样加一个表情只要写几行，不会改到形象本身。
		function moyuFace(kind) {
			const W = '#FFFFFF'
			const eye = (cx, inner) => h('g', { className: 'eyelid',
				style: { transformOrigin: cx + 'px 50px' } }, inner)
			// 圆眼（默认）：白底 + 黑瞳 + 高光
			const roundEye = (cx) => [
				h('ellipse', { cx, cy: 50, rx: 10, ry: 11, fill: W }),
				h('path', { fill: '#1A1A1A', d: `M${cx} 43C${cx - 3} 43 ${cx - 5} 46 ${cx - 5} 50` +
					`C${cx - 5} 54 ${cx - 3} 57 ${cx} 57C${cx + 3} 57 ${cx + 5} 54 ${cx + 5} 50` +
					`C${cx + 5} 46 ${cx + 3} 43 ${cx} 43Z` }),
				h('ellipse', { cx: cx - 3, cy: 47, rx: 2.6, ry: 3, fill: W }),
			]
			// 弯眼笑（^ ^ 形状，用描边弧线）
			const arcEye = (cx) => h('path', {
				d: `M${cx - 9} 53Q${cx} 42 ${cx + 9} 53`,
				stroke: W, strokeWidth: 3.4, fill: 'none', strokeLinecap: 'round'
			})
			// 星星眼：四角星
			const starEye = (cx) => h('path', {
				fill: W,
				d: `M${cx} 39L${cx + 3.2} 47.2L${cx + 11} 50L${cx + 3.2} 52.8` +
					`L${cx} 61L${cx - 3.2} 52.8L${cx - 11} 50L${cx - 3.2} 47.2Z`
			})

			if (kind === 'happy') {
				return {
					eyes: h('g', null, arcEye(38), arcEye(62)),
					mouth: h('path', { d: 'M45 61Q50 68 55 61', stroke: W, strokeWidth: 2, fill: 'none', strokeLinecap: 'round' }),
				}
			}
			if (kind === 'star') {
				return {
					eyes: h('g', null, starEye(38), starEye(62)),
					mouth: h('path', { d: 'M45 61Q50 68 55 61', stroke: W, strokeWidth: 2, fill: 'none', strokeLinecap: 'round' }),
					extra: h('g', { fill: '#3DBFA0' },
						h('path', { d: 'M88 22L90 27L95 29L90 31L88 36L86 31L81 29L86 27Z' }),
						h('path', { d: 'M12 24L13.6 28L18 29.6L13.6 31.2L12 35L10.4 31.2L6 29.6L10.4 28Z' })),
				}
			}
			if (kind === 'cheer') {
				return {
					eyes: h('g', null, arcEye(38), arcEye(62)),
					mouth: h('path', { d: 'M44 60Q50 70 56 60', stroke: W, strokeWidth: 2.2, fill: 'none', strokeLinecap: 'round' }),
					// 撒花：两侧各三颗小点，颜色和菱形呼应
					extra: h('g', null,
						h('circle', { cx: 8, cy: 30, r: 2.4, fill: '#3DBFA0' }),
						h('circle', { cx: 14, cy: 40, r: 1.8, fill: '#F98F72' }),
						h('circle', { cx: 6, cy: 44, r: 1.6, fill: '#3DBFA0' }),
						h('circle', { cx: 92, cy: 30, r: 2.4, fill: '#F98F72' }),
						h('circle', { cx: 86, cy: 40, r: 1.8, fill: '#3DBFA0' }),
						h('circle', { cx: 94, cy: 44, r: 1.6, fill: '#F98F72' })),
				}
			}
			if (kind === 'sleep') {
				return {
					eyes: h('g', null,
						h('path', { d: 'M29 50Q38 58 47 50', stroke: W, strokeWidth: 2.6, fill: 'none', strokeLinecap: 'round' }),
						h('path', { d: 'M53 50Q62 58 71 50', stroke: W, strokeWidth: 2.6, fill: 'none', strokeLinecap: 'round' })),
					mouth: h('path', { d: 'M48 63h4', stroke: W, strokeWidth: 2, strokeLinecap: 'round' }),
					// zzz
					extra: h('text', {
						x: 86, y: 26, fill: '#3DBFA0', fontSize: 15, fontWeight: 700,
						fontFamily: 'ui-rounded, system-ui, sans-serif'
					}, 'z'),
				}
			}
			// focused（默认）：圆眼盯住 + 抿嘴
			return {
				eyes: h('g', null,
					eye(38, roundEye(38)),
					eye(62, h('g', { style: { animationDelay: '.04s' } }, roundEye(62)))),
				mouth: h('path', { d: 'M46 63h8', stroke: W, strokeWidth: 2, strokeLinecap: 'round' }),
			}
		}

		/** 墨鱼形象：会呼吸、触手会摆、按 mood 换表情。 */
		function MoyuMascot(props) {
			const size = (props && props.size) || 40
			const dance = !!(props && props.dance)
			const stale = !!(props && props.stale)
			const mood = (props && props.mood) || (stale ? 'sleep' : 'focused')
			const face = moyuFace(mood)
			// 跳舞时整只左右扭 + 上下颠，配合触手摆动像在蹦。
			// 只加 translate/rotate，不改布局 —— 不会把进度条挤动。
			const rootCls = 'dsw-moyu'
				+ (dance ? ' dsw-moyu-dance' : '')
				+ (stale ? ' dsw-moyu-stale' : '')
			return h('span', {
				style: { display: 'inline-flex', alignItems: 'center', flex: '0 0 auto', lineHeight: 0 },
				title: props && props.title ? props.title : '墨鱼创作工作台'
			},
				h('style', null, MOYU_ANIM_CSS),
				h('svg', {
					className: rootCls,
					width: size, height: size, viewBox: '0 0 100 100',
					xmlns: 'http://www.w3.org/2000/svg',
					'aria-hidden': 'true'
				},
					// 触手：5 条独立路径，各自摆动
					h('g', { fill: '#1A1A1A' },
						h('path', { className: 'tn tn1', d: 'M24 68C20 76 20 84 24 88C28 92 33 90 33 84C33 78 30 72 29 68Z' }),
						h('path', { className: 'tn tn2', d: 'M37 74C34 82 34 90 38 93C42 96 46 93 46 87C46 81 43 77 42 74Z' }),
						h('path', { className: 'tn tn3', d: 'M50 76C49 84 49 92 52 95C56 98 59 94 58 88C57 82 54 78 53 76Z' }),
						h('path', { className: 'tn tn4', d: 'M63 74C66 82 66 90 62 93C58 96 54 93 54 87C54 81 57 77 58 74Z' }),
						h('path', { className: 'tn tn5', d: 'M76 68C80 76 80 84 76 88C72 92 67 90 67 84C67 78 70 72 71 68Z' })),
					// 头部（形象固定，换表情不动这里）
					h('path', { fill: '#1A1A1A', d: 'M50 10C30 10 14 26 14 46C14 58 19 68 27 73L73 73C81 68 86 58 86 46C86 26 70 10 50 10Z' }),
					// 青色菱形
					h('path', { fill: '#3DBFA0', d: 'M50 18L57 25L50 32L43 25Z' }),
					h('path', { fill: '#3DBFA0', d: 'M23 28L30 23L32 31L25 36Z' }),
					h('path', { fill: '#3DBFA0', d: 'M77 28L70 23L68 31L75 36Z' }),
					// 腮红
					h('ellipse', { cx: 28, cy: 60, rx: 6.5, ry: 4, fill: '#F98F72' }),
					h('ellipse', { cx: 72, cy: 60, rx: 6.5, ry: 4, fill: '#F98F72' }),
					// 眼睛 + 嘴 + 附加装饰：全部由表情决定
					face.eyes,
					face.mouth,
					face.extra || null))
		}

		// ── 跨工作台传参（2026-11-18 加）──
		//
		// 宿主的 ctx.layout.selectPanel(id) **只接收面板 id，没有参数通道**，
		// 但「在公众号的我的创作点无封面格子 → 跳到绘图台并带上这篇文章」需要传一个 draftId。
		//
		// 做法：一个模块级邮箱。发起方写好意图再切面板，接收方挂载时读走并清空。
		// 为什么放模块级而不是 window 全局：两个工作台在同一个 JS 模块里，共享这个作用域，
		// 用 window 反而会污染全局、还会在页面刷新后残留一条过期的意图。
		//
		// **接收方必须清空**：不清空的话，用户下次自己手动切到绘图台，
		// 会莫名其妙又关联上上次那篇文章。
		const JumpIntent = {
			pending: null,
			/** 发起：跳去绘图台做某篇文章的封面 */
			toCover: (draftId) => { JumpIntent.pending = { to: 'image', mod: '漫图创作', draftId: String(draftId) } },
			/** 接收：取走并清空。目标不是自己就原样留着，别的工作台还要用 */
			take: (to) => {
				const p = JumpIntent.pending
				if (!p || p.to !== to) return null
				JumpIntent.pending = null
				return p
			}
		}

				// ── 运行时可读配置 ──
		// 设置页改完调 reloadSettings 刷新。骨架确认这条直接影响写作 prompt 的措辞，
		// 所以必须运行时读，不能写死在模块顶层的数组里（会踩 let 的暂时性死区）。
		let WORKBENCH_SETTINGS = {}
		async function reloadSettings() {
			try {
				const r = await apiGet('/api/workbench/settings')
				const m = {}
				;(r && r.settings || []).forEach((it) => { m[it.key] = it.value })
				WORKBENCH_SETTINGS = m
			} catch (e) { /* 读不到就用默认 */ }
			return WORKBENCH_SETTINGS
		}
		function cfgBool(key, dflt) {
			const v = WORKBENCH_SETTINGS[key]
			if (v === undefined || v === '') return dflt
			return String(v) === '1'
		}
		/** 读字符串型配置。空值一律返回 dflt（"没填" 不等于 "要清空"）。 */
		function cfgStr(key, dflt) {
			const v = WORKBENCH_SETTINGS[key]
			if (v === undefined || v === null) return dflt
			const s = String(v).trim()
			return s === '' ? dflt : s
		}

		// 公众号槽位上限。模块级：设置页与「我的创作」的入草稿箱都要用。
		// 公众号账号槽位（2026-12-01 改：不再固定 5 个）。
		//
		// 原来 WECHAT_MAX=5 是三处写死的上限（本文件、init-settings.py 预置
		// wechat1~5、workbench-db.py 的 ENV_KEY_MAP），第 6 个号无处可放。
		// 现在账号改成「按需新增的列表」，槽号取现有最大值 +1，不设上限。
		//
		// 槽号仍然只增不复用：禁用只是把 wechat{N}Disabled 置 1，
		// 数据（草稿、发布记录）全留着，历史里记的账号名依然能对上。
		const WECHAT_SCAN_MAX = 200   // 只是扫描上限，防止脏数据里出现超大槽号时死循环

		/** 扫出所有建过的槽号（升序）。判据：存在 wechat{N}AppId 这一行。 */
		function wechatSlotNumbers() {
			const out = []
			for (let i = 1; i <= WECHAT_SCAN_MAX; i++) {
				if (!cfgStr('wechat' + i + 'AppId', '') && !cfgStr('wechat' + i + 'Name', '')) {
					// 没建过这一槽。但要注意：刚新增、还没填 AppId 的槽也要算
					// （否则新增完就消失）。settings 里有没有这一行，前端看不到，
					// 所以退一步：Name 或 AppId 任一有值即视为存在。
					continue
				}
				out.push(i)
			}
			return out
		}

		/** 账号是否被禁用。 */
		function wechatDisabled(i) {
			return cfgStr('wechat' + i + 'Disabled', '') === '1'
		}

		// 读出所有**可用**的公众号（供发布选号用）。
		//
		// ⚠️ 必须是**模块级**（2026-11-21 修）：原来它定义在 SettingsPanel 组件内部，
		// 而调用它的 onPublish 在 makeApp 作用域里 —— 两者不连通，
		// 点【入草稿箱】直接抛 "wechatAccounts is not defined"（浏览器控制台可见）。
		// 凡是「多个面板都要用、又不依赖组件 state」的东西，一律放这一层。
		//
		// 判据：填了 AppId 且没被禁用（2026-12-01 加禁用判断 —— 禁用的号
		// 不该再出现在发布选号里，否则「禁用」等于没做）。
		// 名字空的话回落到「账号 N」，不然选号框里会出现空选项。
		function wechatAccounts() {
			const out = []
			wechatSlotNumbers().forEach((i) => {
				const appId = cfgStr('wechat' + i + 'AppId', '')
				if (!appId) return
				if (wechatDisabled(i)) return
				out.push({
					slot: i,
					name: cfgStr('wechat' + i + 'Name', '账号 ' + i),
					appId: appId,
				})
			})
			return out
		}

		const S = {
			// 设置分组标题右边的作用范围标签
			setScope: {
				marginLeft: '8px', padding: '1px 7px', borderRadius: '5px',
				fontSize: '10.5px', fontWeight: 600, letterSpacing: '0.2px',
				color: 'var(--dsw-alias-label-secondary)',
				background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent)',
				border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 14%, transparent)',
				verticalAlign: 'middle', cursor: 'help'
			},

			// ── 子工作台切换（公众号 / 绘图 / 技能库 / 设置）──
			//
			// 样式：底部一条贯穿的细线，选中项用一段实心短横压在上面。
			// 原来的「卡片式」（圆角上边框 + 白底）和下面那排模块标签长得太像，
			// 两层看起来是同一个层级。改成下划线后，两层的关系一眼能分开：
			//   上面这排是「换工作台」，下面那排是「换页」。
			appTabs: {
				display: 'flex', alignItems: 'stretch', gap: '2px',
				padding: '0 22px',
				// 贯穿全宽的底线：用 box-shadow 而不是 border-bottom，
				// 这样 1px 线不会把容器撑高，下面的内容不会跳。
				boxShadow: 'inset 0 -1px 0 color-mix(in srgb, var(--dsw-alias-label-primary) 14%, transparent)'
			},
			appTab: {
				position: 'relative',
				padding: '11px 16px 10px',
				border: 'none', background: 'transparent',
				color: 'var(--dsw-alias-label-secondary)',
				font: 'inherit', fontSize: '13.5px', fontWeight: 600,
				cursor: 'pointer', whiteSpace: 'nowrap',
				// 选中态的下划线用 ::after 画不了（内联样式），
				// 改用 box-shadow 画在底部：2px 实心，贴住那条贯穿线。
				boxShadow: 'none'
			},
			appTabOn: {
				color: 'var(--dsw-alias-label-primary)', fontWeight: 700,
				// 下划线：2px 实心色条，inset 偏移到底部，正好压在贯穿线上
				boxShadow: 'inset 0 -2px 0 var(--dsw-alias-label-primary)'
			},
			// 悬停：未选中的给一点反馈，避免整排看着都是死的
			appTabHover: {
				color: 'var(--dsw-alias-label-primary)'
			},

			// ── 创作库操作列 ──
			yesMark: { fontSize: '12px', fontWeight: 600, color: '#067647' },
			noMark: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' },
			draftActions: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'nowrap' },
			// 操作列固定（2026-11-21 加）。字段加到 8 列后，一屏放不下，
			// 横向滚到右边就看不到标题了 —— 人得记住自己在改哪一行。
			//
			// 做法：th/td 都 sticky 贴右边缘，横向滚动时这列不动。
			// 背景必须是不透明的，否则下面的单元格会从按钮缝里透出来。
			// boxShadow 代替 borderLeft：边框会随 scroll 抖动，阴影不会。
			stickyCol: {
				position: 'sticky', right: 0, zIndex: 2,
				background: 'var(--dsw-alias-bg-layer-1)',
				boxShadow: '-8px 0 10px -8px rgba(0,0,0,.22)'
			},
			// 表头那一格要跟着表头底色，不然粘上去是白块
			stickyTh: {
				position: 'sticky', right: 0, zIndex: 3,
				// 表头底色与其它 th 一致（label-primary 的 4% 混色），
				// 只是换成不透明版本 —— sticky 单元格必须挡住下面的内容。
				background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 4%, var(--dsw-alias-bg-layer-1))',
				boxShadow: '-8px 0 10px -8px rgba(0,0,0,.22)'
			},
			draftNext: { padding: '4px 11px', borderRadius: '7px', border: '1px solid var(--dsw-alias-label-primary)',
				background: 'var(--dsw-alias-label-primary)', color: 'var(--dsw-alias-bg-layer-1)',
				font: 'inherit', fontSize: '12px', fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap', flex: '0 0 auto' },
			draftCompose: { padding: '4px 11px', borderRadius: '7px', border: '1px solid #0b6bcb',
				background: '#0b6bcb', color: '#fff', font: 'inherit', fontSize: '12px',
				fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap', flex: '0 0 auto' },
			draftMinor: { display: 'flex', flex: '0 0 auto',
				borderLeft: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 14%, transparent)',
				paddingLeft: '5px' },
			draftMinorBtn: { padding: '4px 7px', borderRadius: '6px', border: '1px solid transparent',
				background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
				font: 'inherit', fontSize: '12px', cursor: 'pointer', whiteSpace: 'nowrap' },

			// ── 设置页 ──
			setHead: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '16px', padding: '16px 0 14px' },
			setGroup: { margin: '20px 0 8px', fontSize: '12px', fontWeight: 640, letterSpacing: '0.04em',
				color: 'var(--dsw-alias-label-secondary)' },
			setSub: { margin: '14px 0 4px', fontSize: '12px', fontWeight: 600,
				color: 'var(--dsw-alias-label-primary)', opacity: 0.75 },
			setRow: { display: 'flex', gap: '18px', alignItems: 'flex-start', padding: '11px 0',
				borderBottom: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 9%, transparent)' },
			setLabel: { flex: '1 1 auto', minWidth: 0 },
			setHint: { margin: '3px 0 0', fontSize: '11.5px', lineHeight: 1.55,
				color: 'var(--dsw-alias-label-secondary)' },
			setMasked: { margin: '4px 0 0', fontSize: '11.5px', fontFamily: 'ui-monospace, Consolas, monospace',
				color: 'var(--dsw-alias-label-secondary)' },
			setCtrl: { flex: '0 0 auto', width: '300px', display: 'flex', justifyContent: 'flex-end' },
			setInput: { width: '100%', boxSizing: 'border-box', padding: '6px 10px', borderRadius: '7px',
				border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 22%, transparent)',
				background: 'transparent', color: 'inherit', font: 'inherit', fontSize: '12.5px' },
			setSave: { padding: '6px 16px', borderRadius: '8px', border: '1px solid var(--dsw-alias-label-primary)',
				background: 'var(--dsw-alias-label-primary)', color: 'var(--dsw-alias-bg-layer-1)',
				font: 'inherit', fontSize: '12.5px', fontWeight: 600, cursor: 'pointer', flex: '0 0 auto' },

			// ── 设置页左右布局（2026-11-24）──
			// 左栏固定宽 184px：够放「数据源 / 自动化 / 公众号 / 绘图 / 创作」五个两字标签，
			// 再宽就挤占右栏；再窄「自动化」三个字要折行。
			// 左栏自己滚，不让整页滚 —— 否则内容长了保存按钮跟着跑出视野。
			setNav: {
				flex: '0 0 184px', minWidth: 0, display: 'flex', flexDirection: 'column',
				gap: '2px', padding: '16px 10px 14px', boxSizing: 'border-box',
				borderRight: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 9%, transparent)',
				background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 2%, transparent)'
			},
			setNavTitle: { padding: '0 8px 10px', fontSize: '13px', fontWeight: 650 },
			setNavItem: {
				display: 'flex', alignItems: 'center', gap: '8px', width: '100%',
				padding: '7px 8px', borderRadius: '7px', border: '1px solid transparent',
				background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
				font: 'inherit', fontSize: '12.5px', textAlign: 'left', cursor: 'pointer'
			},
			// 选中态用浅底 + 主色文字，不用边框 —— 边框会和左栏分隔线叠成双线
			setNavItemOn: {
				background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent)',
				color: 'var(--dsw-alias-label-primary)', fontWeight: 600
			},
			// 右栏顶部的「组名 + 保存」条（2026-11-24 从左栏移到右侧）。
			// 固定在内容区上方，内容滚动时它不动 —— 改完配置随手就能保存。
			setTopBar: {
				display: 'flex', alignItems: 'center', gap: '12px',
				padding: '14px 26px 10px', flex: '0 0 auto',
				borderBottom: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 9%, transparent)'
			},

			// ── 角色选择弹窗（2026-11-28）──
			charMask: {
				position: 'fixed', inset: 0, zIndex: 80, background: 'rgba(0,0,0,0.55)',
				display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '28px'
			},
			// 账号弹窗里的配图角色选择（2026-12-01 加）：
			// 角色选择是从账号编辑弹窗里点开的，必须盖在账号弹窗之上。
			// 两个都用 charMask 的 zIndex:80 时，DOM 里后渲染的赢 ——
			// 而角色弹窗渲染在账号弹窗**之前**（L3915 vs L3974），
			// 于是账号弹窗反而盖住了角色弹窗，点「配图角色」看起来毫无反应。
			charMaskTop: {
				position: 'fixed', inset: 0, zIndex: 120, background: 'rgba(0,0,0,0.55)',
				display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '28px'
			},
			charBox: {
				width: '100%', maxWidth: '760px', maxHeight: '82vh',
				display: 'flex', flexDirection: 'column', gap: '10px',
				background: 'var(--dsw-alias-bg-layer-1)', borderRadius: '14px',
				border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 14%, transparent)',
				boxShadow: '0 24px 64px rgba(0,0,0,0.28)', padding: '18px 20px 20px',
				boxSizing: 'border-box', overflow: 'hidden'
			},
			charHead: { display: 'flex', alignItems: 'center', gap: '12px' },
			charClose: {
				marginLeft: 'auto', width: '26px', height: '26px', borderRadius: '7px',
				border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 16%, transparent)',
				background: 'transparent', color: 'inherit', cursor: 'pointer', font: 'inherit'
			},
			// 网格自己滚：角色多的时候整个弹窗不能跟着长高
			charGrid: {
				display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(132px, 1fr))',
				gap: '10px', overflow: 'auto', paddingTop: '4px', minHeight: 0
			},
			charCard: {
				display: 'flex', flexDirection: 'column', gap: '5px', padding: '7px',
				borderRadius: '10px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 12%, transparent)',
				background: 'transparent', color: 'inherit', cursor: 'pointer', font: 'inherit',
				textAlign: 'left', minWidth: 0
			},
			charCardOn: {
				borderColor: 'var(--dsw-alias-label-primary)',
				background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent)'
			},
			// 4:3 缩略图：角色基准图多为竖版三视图，4:3 + cover 能同时看到脸和身形
			charThumb: {
				width: '100%', aspectRatio: '4 / 3', borderRadius: '7px', objectFit: 'cover',
				background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent)'
			},
			charName: { fontSize: '12px', fontWeight: 600, lineHeight: 1.35, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
			charMeta: { fontSize: '10.5px', color: 'var(--dsw-alias-label-secondary)' },

			// page：整页容器。
			//
			// **height 用 flex 而不是 100%**（2026-11-21 改）。
			// height:100% 要求父元素有确定高度，而这一层外面套了 2~3 层
			// 只写了 flex/overflow 的 div，百分比基准一路解析不到，
			// 最后退化成「内容有多高就多高」—— 内容少的时候整页缩成一截，
			// 内容多的时候又撑破工作区，两种都不是想要的效果。
			//
			// 现在改成「自己吃掉父容器的剩余高度」（flex:1 1 auto + minHeight:0），
			// 父容器只要是 flex 列，就一定能算出确定高度来。
			// 配套：所有挂 S.page 的外层都必须 display:flex + flexDirection:column。
			page: { display: 'flex', flexDirection: 'column', flex: '1 1 auto', height: '100%', minHeight: 0, font: '13px/1.7 system-ui, -apple-system, "Segoe UI", sans-serif', color: 'var(--dsw-alias-label-primary)', position: 'relative', boxSizing: 'border-box' },
			tabs: { display: 'flex', gap: '4px', flexWrap: 'wrap', alignItems: 'center', padding: '12px 22px 10px', borderBottom: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', flex: '0 0 auto' },
			tab: { padding: '5px 12px', borderRadius: '999px', cursor: 'pointer', font: 'inherit', background: 'transparent', whiteSpace: 'nowrap' },
			tabOn: { border: '1px solid var(--dsw-alias-label-primary)', color: 'var(--dsw-alias-label-primary)', fontWeight: 600 },
			tabOff: { border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', color: 'var(--dsw-alias-label-secondary)' },
			head: { padding: '16px 22px 8px', flex: '0 0 auto' },
			h1: { margin: 0, fontSize: '19px', fontWeight: 650, letterSpacing: '-0.01em' },
			sub: { margin: '6px 0 0', fontSize: '12.5px', color: 'var(--dsw-alias-label-secondary)' },
			search: { marginTop: '11px', width: '100%', maxWidth: '420px', boxSizing: 'border-box', padding: '8px 12px', borderRadius: '9px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', background: 'var(--dsw-alias-bg-layer-1)', color: 'inherit', font: 'inherit', outline: 'none' },
			body: { flex: '1 1 auto', overflow: 'auto', padding: '4px 22px 26px' },
			stageHead: { display: 'flex', alignItems: 'baseline', gap: '8px', flexWrap: 'wrap', margin: '18px 0 4px' },
			stageName: { fontSize: '13px', fontWeight: 650 },
			stageMode: { fontSize: '10.5px', padding: '1px 7px', borderRadius: '999px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', color: 'var(--dsw-alias-label-secondary)' },
			stageNote: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', margin: '0 0 10px', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' },
			// 卡片看板底：只在**卡片网格**下面垫一层浅灰，不动整页底色。
			// 整页灰会把工具栏、表头、留白一起变脏，实测观感偏重；
			// 垫在网格上则白卡片自然浮起，且留白仍是干净的。
			// 用 label-primary 百分比混色而非写死灰色，深色主题会自动转成略微提亮。
			grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(228px, 1fr))', gap: '12px', background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 5%, transparent)', borderRadius: '14px', padding: '14px' },
			card: { textAlign: 'left', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', borderRadius: '10px', padding: '12px 13px', background: 'var(--dsw-alias-bg-layer-1)', color: 'inherit', font: 'inherit', cursor: 'pointer', display: 'flex', flexDirection: 'column', gap: '6px', minHeight: '128px' },
			glyph: { width: '26px', height: '26px', borderRadius: '7px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: '13px', fontWeight: 700, background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent)' },
			cardTitle: { fontSize: '14.5px', fontWeight: 650 },
			cardId: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '11px', color: 'var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary))', wordBreak: 'break-all' },
			cardDesc: { fontSize: '12px', lineHeight: '1.6', color: 'var(--dsw-alias-label-secondary)', display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' },
			badge: { alignSelf: 'flex-start', marginTop: 'auto', fontSize: '10.5px', padding: '1px 7px', borderRadius: '999px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', color: 'var(--dsw-alias-label-secondary)' },
			empty: { padding: '46px 0', textAlign: 'center', color: 'var(--dsw-alias-label-secondary)' },
			// 抽屉：选风格 / 选图型 / 选主题色 的右侧面板。
			//
			// **必须 position:fixed**（2026-11-20 修）：
			// 原来是 absolute，靠父容器的 relative 定位。但这个抽屉在弹窗里
			// 挂的是一个 flex:1 1 auto 的窄内容区，430px 宽会出界被裁，
			// 用户看到的只有贴着屏幕边的一小条（实测截图确认）。
			// 改成 fixed 后相对视口定位，挂哪儿都不会被裁。
			// zIndex 100 要高于弹窗本身（60/70 那几层）。
			// 浮层抽屉：top 用 --dsh-wb-top（AppShell 实测写入，见那边的说明），
			// 退路才是桌面窗口的标题栏变量，最后才 0px。
			// 为什么不用 absolute：这些抽屉有的挂在滚动盒里，absolute 会被裁成一条。
			drawer: { position: 'fixed', top: 'var(--dsh-wb-top, var(--dsh-windows-titlebar-height, 0px))', right: 0, bottom: 0, width: '430px', maxWidth: '92vw', zIndex: 100, display: 'flex', flexDirection: 'column', background: 'var(--dsw-alias-bg-layer-1)', borderLeft: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', boxShadow: '-12px 0 32px rgba(0,0,0,.12)' },
			// 页面内的详情抽屉：**只在内容区这个盒子里浮**。
			//
			// 定位方法的取舍（2026-11-21 第三版，前两版都不行，原因已查明）：
			//   ① fixed 贴视口 —— 桌面窗口靠 --dsh-windows-titlebar-height 让开顶栏，
			//      但 Web 界面里宿主没这个变量，回落 0px，抽屉糊住宿主的关闭键。
			//   ② absolute 贴内容区 —— 方向对，但当时那个盒子的 min-width 是 auto，
			//      被表格撑到 1000px 上下，right:0 落在视口右缘之外，
			//      抽屉右缘连同 ✕ 一起被裁。**这才是「还是不行」的真正原因**，
			//      不是定位方式选错了。
			//
			// 所以现在：父容器补了 minWidth:0（见 return），页面不再横向溢出，
			// absolute + top/right/bottom:0 的 right:0 就真的是内容区右边，
			// top:0 就是内容区顶部那条分隔线，底边是内容区底。
			drawerPane: { position: 'absolute', top: 0, right: 0, bottom: 0, width: '430px', maxWidth: '100%', zIndex: 100, display: 'flex', flexDirection: 'column', minWidth: 0, overflow: 'hidden', background: 'var(--dsw-alias-bg-layer-1)', borderLeft: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', boxShadow: '-12px 0 32px rgba(0,0,0,.12)' },
			drawerPaneMask: { position: 'absolute', inset: 0, zIndex: 99 },
			// paddingRight 让出右上角 ✕ 的位置：标题再长也不会压到关闭键下面去。
			drawerHead: { padding: '16px 48px 12px 18px', borderBottom: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', flex: '0 0 auto' },
			drawerBody: { flex: '1 1 auto', overflow: 'auto', padding: '14px 18px 22px', display: 'flex', flexDirection: 'column', gap: '14px' },
			block: { border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', borderRadius: '10px', padding: '12px' },
			blockTitle: { fontSize: '12px', fontWeight: 600, marginBottom: '8px', color: 'var(--dsw-alias-label-secondary)' },
			textarea: { width: '100%', boxSizing: 'border-box', minHeight: '76px', resize: 'vertical', padding: '8px 10px', borderRadius: '8px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', background: 'var(--dsw-alias-bg-layer-2, transparent)', color: 'inherit', font: 'inherit', outline: 'none' },
			btn: { marginTop: '8px', padding: '6px 14px', borderRadius: '8px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', background: 'var(--dsw-alias-bg-layer-2, transparent)', color: 'inherit', font: 'inherit', fontWeight: 600, cursor: 'pointer' },
			doc: { fontSize: '12.5px', lineHeight: '1.75', whiteSpace: 'pre-wrap', color: 'var(--dsw-alias-label-secondary)' },
			close: { position: 'absolute', top: '12px', right: '14px', border: 0, background: 'transparent', color: 'var(--dsw-alias-label-secondary)', fontSize: '16px', cursor: 'pointer', padding: '4px 8px' },
			placeholder: { border: '1px dashed var(--dsw-alias-border-l1)', borderRadius: '10px', padding: '18px', color: 'var(--dsw-alias-label-secondary)' },
			err: { border: '1px solid #b42318', borderRadius: '10px', padding: '10px 12px', color: '#b42318', fontSize: '12.5px', marginTop: '10px', whiteSpace: 'pre-wrap' },
			// 线条统一加深：border-l1 太淡，卡片与表格边界看不出层次。
			// 用 label-primary 的 20% 混色 —— 浅色主题下约等于 #ccc，深色主题下自动变成浅灰线，
			// 同一个值两套主题都成立。改深浅只需动这一个百分比。
			wrap: { marginTop: '12px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', borderRadius: '10px', overflow: 'hidden', overflowX: 'auto' },
			table: { width: '100%', borderCollapse: 'collapse', fontSize: '12.5px' },
			th: { textAlign: 'left', padding: '9px 12px', fontWeight: 600, color: 'var(--dsw-alias-label-secondary)', background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent)', borderBottom: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', whiteSpace: 'nowrap' },
			td: { padding: '9px 12px', borderBottom: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', verticalAlign: 'top' },
			num: { fontVariantNumeric: 'tabular-nums', color: 'var(--dsw-alias-label-secondary)', width: '46px' },
			mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)' },
			tag: { fontSize: '11px', padding: '1px 7px', borderRadius: '999px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap' },
			mini: { padding: '3px 10px', borderRadius: '7px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', background: 'transparent', color: 'inherit', font: 'inherit', fontSize: '12px', cursor: 'pointer', whiteSpace: 'nowrap' },
			miniOff: { opacity: .5, cursor: 'default' },
			toast: { position: 'absolute', left: '50%', bottom: '24px', transform: 'translateX(-50%)', background: 'var(--dsw-alias-label-primary)', color: 'var(--dsw-alias-bg-layer-1)', padding: '8px 16px', borderRadius: '999px', fontSize: '12.5px', whiteSpace: 'nowrap' }
		}

		// 胶囊按钮的基础样式。
		//
		// 为什么提到模块顶层（2026-11-24）：原先每个组件各自 `const pill = {...}`
		// 定义一份，模块级函数（如 newsRadarCard）拿不到组件作用域里的 pill，
		// 一引用就 ReferenceError → 整个面板白屏。放顶层一份，全模块可用；
		// 组件内同名的局部 const 会正常遮蔽它，不影响既有代码。
		const pill = {
			padding: '4px 11px', borderRadius: '999px', cursor: 'pointer',
			font: 'inherit', fontSize: '12px', lineHeight: '1.4',
			border: '1px solid var(--dsw-alias-border-secondary, rgba(0,0,0,.14))',
			background: 'transparent', color: 'var(--dsw-alias-label-secondary)'
		}

		function Icon(app) {
			return function Glyph(props) {
				const size = (props && props.size) || 18
				// 有 logo 的（墨鱼总入口）画 LOGO，其余仍用汉字首字。
				// 侧边栏收起时只剩图标，那里只有 18px —— 位图会糊，所以用 SVG data URI。
				if (app.logo) {
					return h('img', {
						src: MOYU_LOGO_URI,
						alt: app.label || '',
						width: size,
						height: size,
						style: {
							width: size + 'px', height: size + 'px',
							display: 'block', objectFit: 'contain',
							// 未选中时压一点亮度，和汉字图标的 opacity 反馈保持一致
							opacity: props && props.active ? 1 : 0.82
						}
					})
				}
				return h('span', {
					style: {
						width: size, height: size, display: 'inline-flex', alignItems: 'center',
						justifyContent: 'center', fontSize: Math.round(size * 0.7), fontWeight: 600,
						opacity: props && props.active ? 1 : 0.78
					}
				}, app.glyph)
			}
		}

		function copyText(text, cb) {
			try {
				if (navigator.clipboard && navigator.clipboard.writeText) {
					navigator.clipboard.writeText(text).then(cb, cb)
					return
				}
			} catch (err) { /* 兜底 */ }
			try {
				const ta = document.createElement('textarea')
				ta.value = text; ta.style.position = 'fixed'; ta.style.left = '-9999px'
				document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove()
			} catch (err) { /* 忽略 */ }
			cb()
		}

		// 复制富文本：同时写 text/html 与 text/plain。
		// 公众号编辑器不解析 markdown，只有 text/html 才能粘出带格式的正文。
		// ClipboardItem 需要安全上下文（http://127.0.0.1 与 https 都算）。
		// 关键：**绝不静默复制空内容**——失败要如实回报，否则用户以为复制成功了。
		function copyRich(html, text, onOk, onFail) {
			const rich = html || ''
			const plain = text || rich
			if (!plain) {
				if (onFail) onFail('没有可复制的内容')
				return
			}
			const fallback = () => {
				copyText(plain, () => {
					if (onOk) onOk('富文本剪贴板不可用，已复制纯文本')
				})
			}
			try {
				if (navigator.clipboard && window.ClipboardItem && navigator.clipboard.write) {
					const item = new window.ClipboardItem({
						'text/html': new Blob([rich || plain], { type: 'text/html' }),
						'text/plain': new Blob([plain], { type: 'text/plain' })
					})
					navigator.clipboard.write([item]).then(() => { if (onOk) onOk() }, fallback)
					return
				}
			} catch (err) { /* 走降级 */ }
			fallback()
		}

		// ── 顶层技能库（资产视图） ──
		// 回答「系统里装了什么、谁在用它」；不回答「这一步该用什么」——那是各工作台内的技能包。
		// 同一个技能可以被多个工作台引用：这里显示全部引用位置，改技能信息只需改磁盘上一次。
		function SkillLibrary() {
			const reg = SKILL_REGISTRY || { skills: [], packs: [] }
			const skills = reg.skills || []
			const [q, setQ] = React.useState('')
			const [only, setOnly] = React.useState('all')      // all | used | unused
			const [sel, setSel] = React.useState(null)
			const kw = q.trim().toLowerCase()
			const nUsed = skills.filter((s) => (s.usedBy || []).length > 0).length
			const visible = skills
				.filter((s) => only === 'all' ? true
					: only === 'used' ? (s.usedBy || []).length > 0 : (s.usedBy || []).length === 0)
				.filter((s) => !kw || s.name.toLowerCase().includes(kw)
					|| (s.title || '').toLowerCase().includes(kw)
					|| (s.desc || '').toLowerCase().includes(kw))
			const pill = { padding: '4px 11px', borderRadius: '999px', cursor: 'pointer', font: 'inherit', fontSize: '12.5px', background: 'transparent' }
			const M = {
				k: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', marginBottom: '4px' },
				v: { fontSize: '12.5px', lineHeight: '1.75', wordBreak: 'break-all' }
			}
			const chips = [
				['all', '全部 ' + skills.length],
				['used', '已挂流水线 ' + nUsed],
				['unused', '未挂 ' + (skills.length - nUsed)]
			]
			// 用数组装 children：深层 h() 链的尾部括号极易数错，数组形式不会。
			const chipRow = chips.map(([k, label]) => h('button', {
				key: k, type: 'button',
				style: Object.assign({}, pill, only === k ? S.tabOn : S.tabOff),
				onClick: () => setOnly(k)
			}, label))

			const rows = visible.map((s) => {
				const refs = (s.usedBy || []).length
					? h('div', { style: { display: 'flex', gap: '5px', flexWrap: 'wrap' } }, (s.usedBy || []).map((u, i) =>
						h('span', { key: i, style: S.tag },
							(u.packTitle || u.pack).replace('创作技能包', '') + ' · ' + u.stage)))
					: h('span', { style: S.mono }, '未挂流水线')
				return h('tr', { key: s.name }, [
					h('td', { style: S.td }, [
						h('div', { style: { fontWeight: 600 } }, s.title || s.name),
						h('div', { style: Object.assign({}, S.mono, { color: 'var(--dsw-alias-label-secondary)' }) },
							// 子技能标出归属。不标的话，handraw-style 那十几个子技能
							// 会和顶层技能混成一排，看不出「这是某个技能包的内部入口」。
							(s.parent ? s.parent + ' / ' : '') + s.name)
					]),
					h('td', { style: Object.assign({}, S.td, { maxWidth: '340px' }) }, s.desc || '—'),
					h('td', { style: S.td }, refs),
					h('td', { style: S.td }, [
						s.scripts ? h('span', { style: Object.assign({}, S.tag, { marginRight: '6px' }) }, '含脚本') : null,
						h('button', { style: S.mini, type: 'button', onClick: () => setSel(s) }, '详情')
					])
				])
			})

			const table = visible.length === 0
				? h('div', { style: S.placeholder }, '没有匹配的技能')
				: h('div', { style: S.wrap },
					h('table', { style: S.table }, [
						h('thead', null, h('tr', null, ['技能', '作用', '引用位置', '操作'].map((label) =>
							h('th', { key: label, style: S.th }, label)))),
						h('tbody', null, rows)
					]))

			const drawer = sel ? h('div', { style: S.drawer }, [
				h('button', { style: S.close, type: 'button', onClick: () => setSel(null), title: '关闭' }, '✕'),
				h('div', { style: S.drawerHead }, [
					h('h2', { style: { margin: 0, fontSize: '16.5px', fontWeight: 650 } }, sel.title || sel.name),
					h('div', { style: { marginTop: '8px', display: 'flex', gap: '6px', flexWrap: 'wrap' } }, [
						h('span', { style: S.tag }, sel.name),
						sel.root ? h('span', { style: S.tag }, sel.root === 'global' ? '全局安装' : '项目级') : null,
						sel.scripts ? h('span', { style: S.tag }, '含脚本') : null
					])
				]),
				h('div', { style: S.drawerBody }, [
					h('div', { style: S.block }, [
						h('div', { style: S.blockTitle }, '作用'),
						h('div', { style: M.v }, sel.desc || '—')
					]),
					h('div', { style: S.block }, [
						h('div', { style: S.blockTitle }, '引用它的流水线'),
						(sel.usedBy || []).length
							? h('div', null, (sel.usedBy || []).map((u, i) =>
								h('div', { key: i, style: M.v }, '· ' + (u.packTitle || u.pack) + ' → ' + u.stage)))
							: h('div', { style: M.v }, '未挂任何流水线（通用工具，随时可用）')
					]),
					h('div', { style: S.block }, [
						h('div', { style: S.blockTitle }, '位置'),
						h('div', { style: Object.assign({}, M.v, S.mono) }, sel.path || '—')
					]),
					h('div', { style: S.block }, [
						h('div', { style: S.blockTitle }, '怎么调用'),
						h('div', { style: M.v }, '在输入框打 `/技能名` 调用；本工作台流水线里的技能，'
							+ '点工作台「技能包」对应卡片可复制调用指令。')
					])
				])
			]) : null

			return h('div', { style: { display: 'flex', flexDirection: 'column', minHeight: 0, flex: '1 1 auto', position: 'relative' } }, [
				h('div', { style: S.head }, [
					h('h1', { style: S.h1 }, '技能库'),
					h('p', { style: S.sub }, '系统已安装 ' + skills.length + ' 个技能。这是「资产视图」：'
						+ '看得到每个技能被哪些工作台的哪个阶段引用；同一个技能可被多个工作台共用。'
						+ '「这一步该用什么」到各工作台的「技能包」里看。'),
					h('div', { style: S.stageHead }, chipRow.concat([
						h('input', {
							style: Object.assign({}, S.search, { marginTop: 0, maxWidth: '240px', marginLeft: 'auto' }),
							placeholder: '搜索技能名或作用…', value: q,
							onChange: (ev) => setQ(ev.target.value)
						})
					]))
				]),
				h('div', { style: S.body }, table),
				drawer
			])
		}

		// ── 技能包 ──
		function SkillPack(props) {
			const pack = SKILL_PACKS[props.pack] || { title: '技能包', stages: [], skills: [] }
			const [q, setQ] = React.useState('')
			const [sel, setSel] = React.useState(null)
			const [input, setInput] = React.useState('')
			const [toast, setToast] = React.useState('')

			if (!pack.skills || pack.skills.length === 0) {
				return h('div', { style: S.body },
					h('div', { style: S.head }, h('h1', { style: S.h1 }, pack.title || '技能包'),
						h('p', { style: S.sub }, '尚未配置。给这个工作台补技能时，在 tools/gen-catalog.py 的 STAGES 里加一组即可。')),
					h('div', { style: S.placeholder }, '（空）'))
			}
			const kw = q.trim().toLowerCase()
			const visible = pack.skills.filter((s) => !kw ||
				s.name.toLowerCase().includes(kw) ||
				(s.title || '').toLowerCase().includes(kw) ||
				(s.desc || '').toLowerCase().includes(kw))
			const stages = pack.stages
				.map((st) => ({ st, items: visible.filter((s) => s.stage === st.name) }))
				.filter((x) => x.items.length > 0)

			return h('div', { style: { display: 'flex', flexDirection: 'column', minHeight: 0, flex: '1 1 auto' } },
				h('div', { style: S.head },
					h('h1', { style: S.h1 }, pack.title),
					h('p', { style: S.sub }, '共 ' + pack.skills.length + ' 个技能，按流水线阶段分区。点卡片查看说明。'),
					h('input', { style: S.search, placeholder: '搜索技能名或描述…', value: q, onChange: (ev) => setQ(ev.target.value) })
				),
				h('div', { style: S.body },
					stages.length === 0
						? h('div', { style: S.empty }, '没有匹配「' + q + '」的技能')
						: stages.map((x) => h('div', { key: x.st.name },
							h('div', { style: S.stageHead },
								h('span', { style: S.stageName }, x.st.name),
								x.st.mode ? h('span', { style: S.stageMode }, x.st.mode) : null),
							x.st.note ? h('p', { style: S.stageNote }, x.st.note) : null,
							h('div', { style: S.grid }, x.items.map((s) => h('button', {
								key: s.name, type: 'button', style: S.card,
								onClick: () => { setSel(s); setInput('') }
							},
								h('span', { style: S.glyph }, (s.title || s.name).slice(0, 1)),
								h('span', { style: S.cardTitle }, s.title || s.name),
								h('span', { style: S.cardId }, s.name),
								h('span', { style: S.cardDesc }, s.desc || ''),
								s.scripts ? h('span', { style: S.badge }, '含脚本') : null
							)))
						))
				),
				sel ? h('div', { style: S.drawer },
					h('button', { style: S.close, type: 'button', onClick: () => setSel(null), title: '关闭' }, '✕'),
					h('div', { style: S.drawerHead },
						h('h2', { style: { margin: 0, fontSize: '16.5px', fontWeight: 650 } }, sel.title || sel.name),
						h('div', { style: Object.assign({}, S.cardId, { marginTop: '4px' }) }, sel.name),
						h('span', { style: Object.assign({}, S.badge, { marginTop: '8px' }) }, sel.stage || '')),
					h('div', { style: S.drawerBody },
						h('div', { style: S.block },
							h('div', { style: S.blockTitle }, '运行'),
							h('textarea', {
								style: S.textarea, value: input, placeholder: '输入内容，例如主题 / 素材 / 要求…',
								onChange: (ev) => setInput(ev.target.value)
							}),
							h('button', {
								style: S.btn, type: 'button',
								onClick: () => copyText('/' + sel.name + (input.trim() ? ' ' + input.trim() : ''),
									() => { setToast('已复制 /' + sel.name + '，粘贴到输入框发送即可运行'); window.setTimeout(() => setToast(''), 2200) })
							}, '复制调用指令'),
							h('div', { style: Object.assign({}, S.doc, { marginTop: '8px', fontSize: '11.5px' }) },
								'复制后到输入框粘贴发送 —— DSH 里 /技能名 是官方的 skill 调用路径。')),
						h('div', { style: S.block },
							h('div', { style: S.blockTitle }, '说明'),
							h('div', { style: S.doc }, sel.desc || '（无描述）')),
						h('div', { style: S.block },
							h('div', { style: S.blockTitle }, '位置'),
							h('div', { style: S.doc }, (sel.root === 'project' ? '项目级' : '全局') + '技能 · ' + (sel.path || '')))
					)
				) : null,
				toast ? h('div', { style: S.toast }, toast) : null
			)
		}

		// ── 生成选题弹窗：手填预设 → 确定 → 入队并触发生成 ──
		const PRESET_FIELDS = [
			// 赛道：**按 5 个一级分组显示**（optgroups），不再是一长条平铺。
			// 15 个平铺时看不出体系，用户不知道「娱乐」和「情绪心理」是什么关系；
			// 分组后一眼看到 5 大类，找起来也快。
			// 「自动判断」放在最上面、不属于任何组 —— 它不是分类，是"让 Agent 定"。
			{ key: 'genre', label: '赛道', kind: 'select', leadOption: AUTO_GENRE,
			  optgroups: TRACK_GROUPS,
			  hint: '**填入即以此为准**。已按来源与标题预填，但它只是建议——拿不准就选「自动判断」交给 Agent，别把一个错的值带下去。' },
			{ key: 'count', label: '选题数量', kind: 'number', ph: '3', required: true,
			  hint: '默认 3。探索时填 5；心里有数时填 1，省时间。' },
			{ key: 'angle', label: '角度倾向', kind: 'text', ph: '如：从普通人处境切入 / 避开宏观评论',
			  hint: '影响我往哪个方向找角度。' },
			{ key: 'exclude', label: '排除项', kind: 'text', ph: '如：不站队、不煽情、不写政策解读',
			  hint: '比正面描述更有约束力。' },
			{ key: 'viewpoint', label: '个人观点', kind: 'area', ph: '如：这是机制问题，不是个人自律问题',
			  hint: '写方向而不是完整论述；会随选题一路传到写作与审稿。' }
		]


		function EnqueueDialog(props) {
			const row = props.row
			// 灵感笔记走另一套默认值（2026-11-21 改）：
			//   ① 赛道默认「自动判断」——灵感多是随手记的一句话，按它猜赛道
			//      十次错八次（实测「地板革」被判成社会民生、「读书的力量」判成
			//      文化与生活），错赛道会把整篇写歪，不如交给 Agent 看过原文再定。
			//   ② 个人观点预填灵感原文 —— 灵感本来就是作者的观点，弹窗里再让
			//      他手打一遍是重复劳动；预填后可直接改，改成什么就按什么写。
			const isInsp = row && row._kind === 'inspiration'
			// 对标二创（2026-11-22 加）：同样是「先配置再生成」，但默认值不同 ——
			//   ① 个人观点**不预填**：原文是别人的立场，不是用户的。预填等于
			//      诱导他把别人的判断当自己的，最后写出来就是洗稿。
			//   ② 赛道优先用对标账号自己的赛道（用户挑账号时选的），没选才按标题猜 ——
			//      二创的标题通常比热榜标题党信息量足，猜得准一些。
			const isRemix = row && row._kind === 'remix'
			const initViewpoint = isInsp ? String(row.summary || row.title || '') : ''
			const initGenre = isInsp ? AUTO_GENRE : (isRemix && row.track ? row.track : guessGenre(row))

			const [form, setForm] = React.useState({
				count: '3', angle: '', exclude: '', viewpoint: initViewpoint,
				genre: initGenre
			})
			const [busy, setBusy] = React.useState(false)
			const set = (k, v) => setForm((f) => Object.assign({}, f, { [k]: v }))

			const M = {
				overlay: {
					position: 'fixed', inset: 0, background: 'rgba(0,0,0,.38)', zIndex: 9999,
					display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '24px'
				},
				box: {
					width: '520px', maxWidth: '100%', maxHeight: '88vh', display: 'flex', flexDirection: 'column',
					background: 'var(--dsw-alias-bg-layer-1)', borderRadius: '14px',
					border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', boxShadow: '0 18px 48px rgba(0,0,0,.22)',
					color: 'var(--dsw-alias-label-primary)'
				},
				head: { padding: '16px 18px 12px', borderBottom: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)' },
				title: { fontSize: '15.5px', fontWeight: 650 },
				sub: { marginTop: '5px', fontSize: '12.5px', color: 'var(--dsw-alias-label-secondary)' },
				body: { padding: '14px 18px', overflow: 'auto', display: 'flex', flexDirection: 'column', gap: '13px' },
				label: { fontSize: '12.5px', fontWeight: 600 },
				input: {
					width: '100%', boxSizing: 'border-box', marginTop: '5px', padding: '7px 10px', borderRadius: '8px',
					border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', background: 'var(--dsw-alias-bg-layer-2, transparent)',
					color: 'inherit', font: 'inherit', outline: 'none'
				},
				area: {
					width: '100%', boxSizing: 'border-box', marginTop: '5px', minHeight: '58px', resize: 'vertical',
					padding: '7px 10px', borderRadius: '8px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)',
					background: 'var(--dsw-alias-bg-layer-2, transparent)', color: 'inherit', font: 'inherit', outline: 'none'
				},
				hint: { marginTop: '4px', fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)' },
				foot: { padding: '12px 18px', borderTop: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', display: 'flex', justifyContent: 'flex-end', gap: '8px' },
				btn: { padding: '7px 16px', borderRadius: '8px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', background: 'transparent', color: 'inherit', font: 'inherit', cursor: 'pointer' },
				primary: { padding: '7px 18px', borderRadius: '8px', border: '1px solid var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-label-primary)', color: 'var(--dsw-alias-bg-layer-1)', font: 'inherit', fontWeight: 600, cursor: 'pointer' }
			}

			const confirm = async () => {
				setBusy(true)
				try {
					await props.onConfirm(row, {
						count: Number(form.count) || 3,
						angle: form.angle.trim(),
						exclude: form.exclude.trim(),
						viewpoint: form.viewpoint.trim(),
						genre: form.genre === AUTO_GENRE ? '' : form.genre
					})
					props.onClose()
				} finally {
					setBusy(false)
				}
			}

			// 副标题：灵感场景要让人看清「这句话是从哪篇文章想出来的」，
			// 所以优先显示参考素材的标题，而不是把灵感原文再抄一遍
			// （原文已经在下面的「个人观点」框里了）。
			const refTitle = isInsp && row.source ? String(row.source.title || '') : ''
			const subText = isInsp
				? ('灵感笔记' + (refTitle
					? '　·　参考素材：' + refTitle.slice(0, 34) + (refTitle.length > 34 ? '…' : '')
					: '　·　未关联爆文（将只用灵感本身立意）'))
				: isRemix
					? ('对标二创　·　' + String(row.title || '').slice(0, 34)
						+ (String(row.title || '').length > 34 ? '…' : '')
						+ '　·　换角度重写，不复制原文'
						+ (row.account ? '　·　对标：' + row.account : ''))
					: (row.title + '  ·  ' + row.platform + ' · ' + row.date)

			return h('div', {
				style: M.overlay,
				onClick: (ev) => { if (ev.target === ev.currentTarget && !busy) props.onClose() }
			},
				h('div', { style: M.box },
					h('div', { style: M.head },
						h('div', { style: M.title }, isInsp ? '生成选题 · 灵感笔记' : (isRemix ? '生成选题 · 对标二创' : '生成选题')),
						h('div', { style: M.sub }, subText,
							// 弹窗里也要能回看原文：否则点开弹窗就找不到那篇文章了。
							row.url ? h('a', {
								href: row.url, target: '_blank', rel: 'noreferrer noopener',
								style: { marginLeft: '8px', color: 'inherit', textDecoration: 'underline' },
								title: '在新标签页打开原文'
							}, '打开原文 ↗') : null)),
					h('div', { style: M.body },
						PRESET_FIELDS.map((f) => {
							// 灵感场景下「个人观点」的提示要换：这里预填的是一整段
							// 灵感原文，不是一句话的方向，提示得说清「可以删减」
							const hintText = (isInsp && f.key === 'viewpoint')
								? '已预填灵感原文——它就是这篇文章的立场，可直接改。建议删到一两句能被反驳的判断，太长 Agent 会抓不住重点。'
								: (isInsp && f.key === 'genre')
									? '灵感只有一句话时按它猜赛道很容易错，默认交给 Agent 看过原文再定。'
									: (isRemix && f.key === 'viewpoint')
										? '这里填**你自己**的判断。别把原文观点抄进来——那是别人写的，抄进来这条二创就成洗稿了。留空则由 Agent 拆完素材再提角度。'
										: f.hint
							return h('div', { key: f.key },
								h('div', { style: M.label }, f.label + (f.required ? ' *' : '')),
								f.kind === 'area'
									? h('textarea', {
										style: M.area, value: form[f.key], placeholder: f.ph,
										onChange: (ev) => set(f.key, ev.target.value)
									})
									: f.kind === 'select'
										? h('select', {
											style: Object.assign({}, M.input, { cursor: 'pointer' }),
											value: form[f.key],
											onChange: (ev) => set(f.key, ev.target.value)
										},
											// 有 optgroups 就分组渲染（赛道用它显示 5 个一级）。
											// 「自动判断」单独放最上面、不属于任何一级 ——
											// 它不是分类，是"让 Agent 自己定"的一个开关值。
											f.optgroups
												? [
													f.leadOption
														? h('option', { key: '__lead', value: f.leadOption }, f.leadOption)
														: null,
													...f.optgroups.map((g) => h('optgroup', {
														key: g.label, label: g.label
													}, g.items.map((o) => h('option', { key: o, value: o }, o))))
												]
												: (f.options || []).map((o) => h('option', { key: o, value: o }, o)))
										: h('input', {
											style: M.input, value: form[f.key], placeholder: f.ph,
											type: f.kind === 'number' ? 'number' : 'text',
											onChange: (ev) => set(f.key, ev.target.value)
										}),
								h('div', { style: M.hint }, hintText))
						}),
						h('div', { style: Object.assign({}, M.hint, { fontSize: '11px' }) },
							'* 为必填；其余留空即按默认生成。')),
					h('div', { style: M.foot },
						h('button', { style: M.btn, type: 'button', disabled: busy, onClick: props.onClose }, '取消'),
						h('button', { style: M.btn, type: 'button', disabled: busy, onClick: () => setForm({ count: '3', angle: '', exclude: '', viewpoint: initViewpoint, genre: initGenre }) }, '清空'),
						h('button', { style: M.primary, type: 'button', disabled: busy, onClick: confirm }, busy ? '提交中…' : '确定并生成')))
			)
		}

		// ── 每日热榜：7 个平台的「今天大家在搜什么」 ──
		// 和「爆文库」是**两个平级模块**，不是一页里的两个页签：
		//   热榜 = 实时风向，7 个平台、天天变、7 天滚动归档；
		//   爆文库 = 已经跑出数据的文章，按日期回溯、带封面和互动明细。
		// 早先把两者塞进一个「素材库」页签，结果爆文库根本找不到入口。
		function HotRankLibrary(props) {
			const [arch, setArch] = React.useState(() => loadMaterialArchive())
			const [fetching, setFetching] = React.useState(false)
			const [fetchNote, setFetchNote] = React.useState('')
			// 采集后是否自动生成选题。**从设置页读，不再用 localStorage**
			// （2026-11-18 改）：这个开关决定要不要花几分钟跑 Agent，属于长期偏好，
			// 存 localStorage 换台机器就丢，而且和设置页那一项会打架（两处各存一份）。
			// 本地仍留一份 state 供本页即时切换；改动会写回设置表。
			const [autoGen, setAutoGen] = React.useState(() => cfgBool('autoTopicEnabled', false))
			// 设置是异步加载的（reloadSettings 在 AppView 挂载时跑），
			// 首次渲染可能还是旧值。settingsReady 后同步一次，避免「明明开着却显示关」。
			React.useEffect(() => {
				setAutoGen(cfgBool('autoTopicEnabled', false))
			}, [WORKBENCH_SETTINGS.autoTopicEnabled])
			const putAutoGen = async (v) => {
				setAutoGen(v)
				try {
					await apiPost('/api/workbench/settings', { values: { autoTopicEnabled: v ? '1' : '0' } })
				} catch (err) {
					// 这里原来调的是裸 flash()，但本组件作用域里没有它 ——
					// 保存失败时会抛 ReferenceError，把真正的错误盖掉（2026-11-21 扫描发现）。
					// 改用本页自己的 fetchNote，那才是这个组件能显示提示的地方。
					setFetchNote('保存开关失败：' + String((err && err.message) || err))
				}
			}
			const [scheduleHour, setScheduleHour] = React.useState(null)
			const dates = (arch.dates || []).slice().sort()
			const byDate = arch.byDate || {}
			const [day, setDay] = React.useState(
				arch.today && byDate[arch.today] ? arch.today : (dates[dates.length - 1] || ''))
			const rowsOfDay = byDate[day] || []
			const platforms = [...new Set(rowsOfDay.map((r) => r.platform))]
			const [tab, setTab] = React.useState('')
			const activeTab = platforms.indexOf(tab) >= 0 ? tab : (platforms[0] || '')
			const [q, setQ] = React.useState('')
			// 「逐条明细」表格的分页（2026-11-27 加）。单个平台一天 50 条，
			// 全量铺表格会明显卡；按页切片，翻页条在表格下面。
			const [hotPage, setHotPage] = React.useState(0)
			const HOT_PAGE = 50
			const rowState = props.rowState || {}
			const pending = props.pending || {}

			React.useEffect(() => {
				let alive = true
				apiGet('/api/workbench/materials').then((d) => {
					if (!alive || !d || !d.snapshot) return
					setArch(d.snapshot)
					saveMaterialArchive(d.snapshot)
					if (d.scheduleHour != null) setScheduleHour(d.scheduleHour)
				}).catch(() => { /* 用内置快照兜底 */ })
				return () => { alive = false }
			}, [])

			const doFetch = async () => {
				setFetching(true); setFetchNote('')
				try {
					const r = await apiPost('/api/workbench/fetch', {})
					if (r && r.snapshot) {
						setArch(r.snapshot); saveMaterialArchive(r.snapshot)
						if (r.snapshot.today && r.snapshot.byDate && r.snapshot.byDate[r.snapshot.today]) {
							setDay(r.snapshot.today); setQ('')
						}
					}
					const okFetch = !!(r && r.ok)
					setFetchNote(okFetch
						? '已更新 ' + ((r.snapshot && r.snapshot.fetchedAt) || '')
						: '采集失败：' + String((r && r.error) || '未知原因'))

					// 采集成功后自动生成今日选题。
					// 链路：采集 → topic-pipeline 写加工指令 → 投给 Agent 按四步加工 → 落库。
					// 以前这一步是断的：采集只更新界面，没人把指令交给 Agent，
					// 于是「今日」永远是 0 条。
					if (okFetch && autoGen && typeof props.onGenerateDaily === 'function') {
						setFetchNote('素材已更新，正在生成今日选题…')
						try {
							await props.onGenerateDaily()
							setFetchNote('素材已更新，选题生成指令已投递给 Agent')
						} catch (err) {
							setFetchNote('素材已更新，但生成选题失败：' +
								String((err && err.message) || err))
						}
					}
				} catch (err) {
					setFetchNote('采集失败：' + String((err && err.message) || err))
				} finally { setFetching(false) }
			}

			const pill = { padding: '4px 11px', borderRadius: '999px', cursor: 'pointer', font: 'inherit', fontSize: '12.5px', background: 'transparent' }
			const sel = {
				padding: '5px 9px', borderRadius: '8px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)',
				background: 'var(--dsw-alias-bg-layer-1)', color: 'inherit', font: 'inherit', fontSize: '12.5px', outline: 'none'
			}
			const dayLabel = (d) => d === arch.today ? d + '（今天）' : d
			const qq = q.trim().toLowerCase()

			// 「逐条明细」的分页切片（2026-11-27 加）。
			// **必须放在组件顶层**：第一次插到了下面 hotCard 函数体里面，
			// 于是渲染平台卡片时执行到引用 hotPageCount 的地方直接 ReferenceError，
			// 整个每日热榜白屏。教训：插变量前要看清自己落在哪个作用域。
			const hotFiltered = rowsOfDay
				.filter((r) => r.platform === activeTab && (!qq || (r.title || '').toLowerCase().includes(qq)))
			const hotPageCount = Math.max(1, Math.ceil(hotFiltered.length / HOT_PAGE))
			const hotPageRows = hotFiltered.slice(hotPage * HOT_PAGE, hotPage * HOT_PAGE + HOT_PAGE)
			const hotGoto = (n) => setHotPage(Math.min(Math.max(0, n), hotPageCount - 1))

			// 平台卡片：每条榜单露前三 + 热度 + 快照时间（对应竞品「全网热榜」的卡片总览）
			const hotCard = (p) => {
				const list = rowsOfDay.filter((r) => r.platform === p)
				const top = list.slice(0, 3)
				return h('div', {
					key: p, style: {
						border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', borderRadius: '10px',
						padding: '11px 12px', background: 'var(--dsw-alias-bg-layer-1)',
						display: 'flex', flexDirection: 'column', gap: '6px', minHeight: '132px'
					}
				},
					h('div', { style: { display: 'flex', alignItems: 'baseline', gap: '7px' } },
						h('span', { style: { fontSize: '13px', fontWeight: 650 } }, p),
						h('span', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' } }, list.length + ' 条'),
						h('button', {
							style: Object.assign({}, pill, S.tabOff, { marginLeft: 'auto', fontSize: '11px', padding: '1px 8px' }),
							type: 'button', onClick: () => setTab(p)
						}, '完整榜单 →')),
					top.map((r, i) => h('div', {
						key: r.key, style: { display: 'flex', gap: '6px', fontSize: '12px', lineHeight: '1.5' }
					},
						h('span', { style: { flex: '0 0 auto', color: i === 0 ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)', fontWeight: i === 0 ? 650 : 400 } }, (i + 1) + '.'),
						h('span', {
							style: {
								flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
								color: i === 0 ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)'
							}
						}, r.title),
						r.hot ? h('span', { style: { flex: '0 0 auto', fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' } }, fmtHot(r.hot)) : null)),
					h('div', { style: { marginTop: 'auto', fontSize: '10.5px', color: 'var(--dsw-alias-label-secondary)' } },
						'最新快照 ' + (arch.fetchedAt || '—')))
			}

			if (!dates.length) {
				return h('div', { style: { display: 'flex', flexDirection: 'column', minHeight: 0, flex: '1 1 auto' } },
					h('div', { style: S.head },
						h('h1', { style: S.h1 }, '每日热榜'),
						h('p', { style: S.sub }, '还没有热榜归档。跑 tools/gen-materials.py 抓一次，或点下面的按钮。'),
						h('div', { style: S.stageHead },
							h('button', {
								style: Object.assign({}, pill, S.tabOn, { cursor: fetching ? 'default' : 'pointer' }),
								type: 'button', disabled: fetching, onClick: doFetch
							}, fetching ? '采集中…' : '手动采集当天热点'),
							h('label', {
								style: {
									display: 'inline-flex', alignItems: 'center', gap: '5px',
									fontSize: '12.5px', cursor: 'pointer', userSelect: 'none',
									color: 'var(--dsw-alias-label-secondary)'
								},
								title: '勾上：采集成功后自动把「生成今日选题」指令投给 Agent'
							},
								h('input', {
									type: 'checkbox', checked: autoGen,
									onChange: (ev) => putAutoGen(ev.target.checked)
								}),
								'采集后自动生成选题'),
							fetchNote ? h('span', {
								style: {
									marginLeft: 'auto', fontSize: '12px', whiteSpace: 'nowrap',
									color: fetchNote.indexOf('失败') >= 0 ? 'var(--dsw-alias-label-error, #c0392b)' : 'var(--dsw-alias-label-secondary)'
								}
							}, fetchNote) : null)),
					h('div', { style: S.body }, h('div', { style: S.placeholder }, '（空）')))
			}

			return h('div', { style: { display: 'flex', flexDirection: 'column', minHeight: 0, flex: '1 1 auto' } },
				h('div', { style: S.head },
					h('h1', { style: S.h1 }, '每日热榜'),
					// 渠道名**按实际归档数据生成**，不写死（2026-12-03 修）。
					// 原来这句是「微博 / 知乎 / 百度 / 抖音 / 今日头条 / B站 / AI」，
					// 里面提到的 B站 根本没接（采集清单里没有它），
					// 而真正在采的 AI·热点 / AI·资讯 又没列出来 ——
					// 用户看到的渠道名和实际有数据的渠道对不上，反而更难判断哪里出了问题。
					h('p', { style: S.sub },
						(platforms.length ? platforms.join(' / ') : '（还没有采集到任何渠道）')
						+ ' 共 ' + platforms.length + ' 路榜单，只保留最近 7 天，默认看当天。归档 '
						+ (arch.fetchedAt || '—')
						+ '；可查区间 ' + (dates[0] || '—') + ' ~ ' + (dates[dates.length - 1] || '—')
						+ '（' + dates.length + ' 天）。'),
					h('div', { style: S.stageHead },
						h('input', {
							type: 'date', value: day,
							min: dates[0] || undefined, max: dates[dates.length - 1] || undefined,
							style: sel,
							onChange: (ev) => { setDay(ev.target.value); setQ('') }
						}),
						h('span', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap' } },
							rowsOfDay.length ? '· ' + rowsOfDay.length + ' 条' : '· 该日期没有归档'),
						arch.today && day !== arch.today && byDate[arch.today]
							? h('button', {
								style: Object.assign({}, pill, S.tabOff), type: 'button',
								onClick: () => { setDay(arch.today); setQ('') }
							}, '回到今天') : null,
						h('button', {
							style: Object.assign({}, pill, S.tabOn, { cursor: fetching ? 'default' : 'pointer' }),
							type: 'button', disabled: fetching, onClick: doFetch
						}, fetching ? '采集中…' : '手动采集当天热点'),
						h('label', {
								style: {
									display: 'inline-flex', alignItems: 'center', gap: '5px',
									fontSize: '12.5px', cursor: 'pointer', userSelect: 'none',
									color: 'var(--dsw-alias-label-secondary)'
								},
								title: '勾上：采集成功后自动把「生成今日选题」指令投给 Agent'
							},
								h('input', {
									type: 'checkbox', checked: autoGen,
									onChange: (ev) => putAutoGen(ev.target.checked)
								}),
								'采集后自动生成选题'),
						fetchNote ? h('span', {
							style: {
								marginLeft: 'auto', fontSize: '12px', whiteSpace: 'nowrap',
								color: fetchNote.indexOf('失败') >= 0 ? 'var(--dsw-alias-label-error, #c0392b)' : 'var(--dsw-alias-label-secondary)'
							}
						}, fetchNote) : null)),
				h('div', { style: S.body },
					props.error ? h('div', { style: S.err }, props.error) : null,
					!rowsOfDay.length
						? h('div', { style: S.placeholder },
							'「' + dayLabel(day) + '」这一天没有归档数据。有归档的日期：' + dates.join('、'))
						: h('div', null,
							h('div', { style: Object.assign({}, S.grid, { gridTemplateColumns: 'repeat(auto-fill, minmax(268px, 1fr))' }) },
								platforms.map(hotCard)),
							h('div', { style: Object.assign({}, S.stageHead, { marginTop: '12px' }) },
								h('span', { style: S.stageName }, '逐条明细'),
								platforms.map((p) => {
									const cnt = rowsOfDay.filter((r) => r.platform === p).length
									// 空渠道要一眼看出来（2026-12-03 加）：
									// 原来只显示「微博 · 0」，跟「微博 · 50」长得一样，
									// 只是数字不同 —— 用户看到「只有 2 个渠道有数据」
									// 却不知道该关注哪几个。现在 0 条的变灰 + 桔色边框。
									return h('button', {
										key: p, type: 'button',
										title: cnt ? (p + '：' + cnt + ' 条')
											: (p + '：这天没采到。接口挂掉或限流时会是 0 条，看"手动采集当天热点"的返回说明。'),
										style: Object.assign({}, pill, activeTab === p ? S.tabOn : S.tabOff,
											cnt ? null : {
												opacity: .55,
												borderColor: 'color-mix(in srgb, #b54708 45%, transparent)',
												color: '#b54708'
											}),
										onClick: () => { setTab(p); setHotPage(0) }
									}, p + ' · ' + cnt)
								}),
								h('input', {
									style: Object.assign({}, S.search, { marginTop: 0, maxWidth: '180px', marginLeft: 'auto' }),
									placeholder: '搜索话题…', value: q,
									// 搜索一变回第 1 页，否则停在末页会看到空表
									onChange: (ev) => { setQ(ev.target.value); setHotPage(0) }
								}),
								// 分页控件放在标题栏右侧（表格层级太深，塞进表尾极易写错括号）
								hotPageCount > 1
									? h('span', {
										style: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)' }
									},
										h('button', {
											style: Object.assign({}, S.mini, hotPage === 0 ? { opacity: .45 } : null),
											type: 'button', disabled: hotPage === 0, onClick: () => hotGoto(hotPage - 1)
										}, '上一页'),
										h('span', null, (hotPage + 1) + '/' + hotPageCount),
										h('button', {
											style: Object.assign({}, S.mini, hotPage >= hotPageCount - 1 ? { opacity: .45 } : null),
											type: 'button', disabled: hotPage >= hotPageCount - 1, onClick: () => hotGoto(hotPage + 1)
										}, '下一页'))
									: h('span', {
										style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)' }
									}, hotFiltered.length + ' 条')),
							h('div', { style: S.wrap },
								h('table', { style: S.table },
									h('thead', null, h('tr', null,
										h('th', { style: Object.assign({}, S.th, S.num) }, '序号'),
										h('th', { style: S.th }, '热榜话题'),
										// 推荐赛道（2026-11-19 加）：采集时就打好的候选标签。
										// 放在「热度」前面 —— 挑素材时最该先看的是「这条能写哪几类」，
										// 热度高低是第二位的判断。
										h('th', { style: Object.assign({}, S.th, { width: '132px', whiteSpace: 'nowrap' }) }, '推荐赛道'),
										h('th', { style: S.th }, '热度'),
										h('th', { style: S.th }, '原文链接'),
										h('th', { style: S.th }, '话题日期'),
										h('th', { style: S.th }, '已生成选题'),
										h('th', { style: S.th }, '操作'))),
									h('tbody', null, hotPageRows.map((r) => h('tr', { key: r.key },
											h('td', { style: Object.assign({}, S.td, S.num) }, r.rank),
											h('td', { style: S.td }, [
												h('div', null, r.title),
												r.summary ? h('div', {
													style: {
														marginTop: '3px', fontSize: '11.5px', lineHeight: '1.5',
														color: 'var(--dsw-alias-label-secondary)'
													}
												}, r.summary + (r.sourceName ? '　— ' + r.sourceName : '')) : null
											]),
											// 推荐赛道：首选加粗，其余淡色。
											// 判不出来就显示「—」——**不塞兜底值**，
											// 塞个「文化与生活」会让人以为真判出来了。
											h('td', { style: S.td }, (() => {
												const ts = r.tracks || []
												if (!ts.length) {
													return h('span', {
														style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)', opacity: 0.6 },
														title: '标题里没有可判赛道的词，需要看原文才能定'
													}, '—')
												}
												return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
													ts.map((x, i) => h('span', {
														key: x.track,
														style: {
															fontSize: '11px', lineHeight: '1.5', whiteSpace: 'nowrap',
															fontWeight: i === 0 ? 650 : 400,
															color: i === 0 ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)'
														},
														// 悬停显示命中了哪些词 —— 让人知道这不是黑盒判断
														title: x.track + '（命中：' + (x.hits || []).join('、') + '，得分 ' + x.score + '）'
													}, x.track)))
											})()),
											h('td', { style: S.td }, fmtHot(r.hot)),
											h('td', { style: S.td }, r.url
												? h('a', { href: r.url, target: '_blank', rel: 'noreferrer noopener', style: S.mono }, '打开原文')
												: h('span', { style: S.mono }, '—')),
											h('td', { style: Object.assign({}, S.td, S.mono) }, r.date),
											// 是否已生成选题：独立一列，一眼扫得出来。
											// 以前是拿操作列的按钮状态兼职表达（按钮变成「已出选题」且禁用），
											// 那样这行能不能点要靠读按钮文字才知道，扫表不直观。
											h('td', { style: S.td },
												rowState[r.key] === 'analyzed'
													? h('span', { style: S.yesMark }, '是')
													: h('span', { style: S.noMark }, '否')),
											h('td', { style: S.td },
												rowState[r.key] === 'analyzed'
													// 已生成过的仍给个入口：想再出一版选题（换方向）时不用换平台重找
													? h('button', {
														style: Object.assign({}, S.mini, S.miniOff), type: 'button',
														disabled: !!pending[r.key],
														onClick: () => props.onPick(r)
													}, '再生成')
													: h('button', {
														style: S.mini, type: 'button', disabled: !!pending[r.key],
														onClick: () => props.onPick(r)
													}, pending[r.key] ? '生成中…'
														: rowState[r.key] === 'queued' ? '待生成 · 改参数' : '生成选题'))))))))))
		}

		// 取一条记录（草稿 / 发布 / 选题）的「来源」展示文本。
		// 后端已做三级回退（采集素材 > 选题标题 > 草稿主题），这里只负责挑字段。
		// source_kind 用来区分是哪一级，必要时给个前缀，别让人以为都是新闻素材。
		function sourceTextOf(r) {
			if (!r) return ''
			const v = r.source_display || r.source_title || r.draft_theme || r.topic_title || r.theme || ''
			return String(v || '').trim()
		}

		// 资讯雷达的单张卡片。
		// 抽成独立函数而不是内联在 map 里（2026-11-24）：
		// 内联时 h() 的括号叠了 7 层，改一次错一次（实测错了三回）。
		// 抽出来之后每层结构一眼能看清。
		function newsRadarCard(x, fmtTime, onPick) {
			const meta = h('div', {
				style: {
					fontSize: '10.5px', color: 'var(--dsw-alias-label-secondary)',
					display: 'flex', gap: '8px', flexWrap: 'wrap'
				}
			},
				h('span', { style: { fontWeight: 650 } }, x.source),
				h('span', null, fmtTime(x.time)))

			const titleEl = h('div', { style: { fontSize: '13.5px', fontWeight: 600, lineHeight: '1.5' } }, x.title)

			const summaryEl = x.summary
				? h('div', { style: { fontSize: '12px', lineHeight: '1.65', color: 'var(--dsw-alias-label-secondary)' } },
					x.summary.length > 220 ? x.summary.slice(0, 220) + '…' : x.summary)
				: h('div', { style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', opacity: 0.6 } },
					'（这个源没给摘要，需打开原文）')

			const trackEls = (x.tracks && x.tracks.length)
				? h('div', { style: { display: 'flex', gap: '5px', flexWrap: 'wrap' } },
					x.tracks.slice(0, 3).map((tk, i) => h('span', {
						key: tk.track,
						style: {
							fontSize: '10.5px', padding: '1px 7px', borderRadius: '9px',
							fontWeight: i === 0 ? 650 : 400,
							color: i === 0 ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)',
							background: 'var(--dsw-alias-bg-layer-2, rgba(0,0,0,.04))'
						},
						title: tk.track + '（命中：' + (tk.hits || []).join('、') + '）'
					}, tk.track)))
				: null

			const linkEl = x.url
				? h('a', {
					href: x.url, target: '_blank', rel: 'noreferrer noopener',
					style: Object.assign({}, S.mono, { fontSize: '11.5px' })
				}, '打开原文')
				: h('span', { style: Object.assign({}, S.mono, { fontSize: '11.5px' }) }, '—')

			// 入选题库：走与热榜同一条链路（分析队列）。
			// 字段名必须和热榜行对齐 —— enqueue 读的是 key/hot/date，
			// 传 sourceKey 会在入队时静默丢来源。
			const pickEl = typeof onPick === 'function'
				? h('button', {
					type: 'button',
					style: Object.assign({}, pill, S.tabOff, { marginLeft: 'auto', fontSize: '11.5px' }),
					onClick: () => onPick({
						key: x.key,
						platform: x.source,
						title: x.title,
						url: x.url,
						hot: x.heat || '',
						date: x.fetchedAt ? String(x.fetchedAt).slice(0, 10) : '',
						summary: x.summary || ''
					})
				}, '入选题库')
				: null

			const foot = h('div', { style: { marginTop: 'auto', display: 'flex', gap: '8px', alignItems: 'center' } },
				linkEl, pickEl)

			return h('div', {
				key: x.key,
				style: {
					display: 'flex', flexDirection: 'column', gap: '6px',
					padding: '10px 12px', borderRadius: '10px',
					border: '1px solid var(--dsw-alias-border-secondary, rgba(0,0,0,.1))',
					background: 'var(--dsw-alias-bg-layer-1)'
				}
			}, meta, titleEl, summaryEl, trackEls, foot)
		}

		// ── 资讯雷达：RSS 订阅流（2026-11-24 加）──
		//
		// 为什么独立成一个模块、不并进「每日热榜」：
		//   热榜是**榜单**（7 平台、有排名、只有标题、天天变、7 天归档）；
		//   资讯雷达是**订阅流**（我订的源又发了什么、带正文摘要、可能含旧文、按信源组织）。
		//   两者字段和用法都不同 —— 混在一起热榜列表会失真，也做不了
		//   「只看有摘要的」「按信源筛」这类 RSS 专属操作。
		//
		// 数据来源：tools/gen-rss.py 抓 OPML 里配置的源（复用 news-aggregator-skill
		// 的解析能力），写 lib/rss.snapshot.json，走 /api/workbench/rss。
		function NewsRadar(props) {
			const [snap, setSnap] = React.useState(null)
			const [loading, setLoading] = React.useState(true)
			const [fetching, setFetching] = React.useState(false)
			const [note, setNote] = React.useState('')
			const [src, setSrc] = React.useState('')     // 信源筛选（'' = 全部）
			const [q, setQ] = React.useState('')
			const [onlySum, setOnlySum] = React.useState(false) // 只看有摘要的
			// 分页（2026-11-27 加）：RSS 一天就抓 200+ 条，卡片流全量铺会很长、也很卡。
			// 筛选项一变就回第 1 页，否则会停在已经不存在的页上。
			const [page, setPage] = React.useState(0)
			const PAGE_SIZE = 20

			React.useEffect(() => {
				let alive = true
				apiGet('/api/workbench/rss').then((d) => {
					if (!alive) return
					setSnap(d && d.snapshot ? d.snapshot : null)
				}).catch((err) => {
					if (alive) setNote('读取失败：' + String((err && err.message) || err))
				}).finally(() => { if (alive) setLoading(false) })
				return () => { alive = false }
			}, [])

			const doFetch = async () => {
				setFetching(true); setNote('')
				try {
					const r = await apiPost('/api/workbench/rss', { limit: 5 })
					if (r && r.snapshot) setSnap(r.snapshot)
					setNote(r && r.ok
						? '已更新 ' + ((r.snapshot && r.snapshot.fetchedAt) || '')
						: '采集失败：' + String((r && r.error) || '未知原因'))
				} catch (err) {
					setNote('采集失败：' + String((err && err.message) || err))
				} finally {
					setFetching(false)
				}
			}

			const items = (snap && snap.items) || []
			const feeds = (snap && snap.feeds) || []
			// 信源清单：优先用快照 feeds（含失败源），没有就从 items 反推
			const sources = feeds.length ? feeds.map((f) => f.name) : [...new Set(items.map((x) => x.source))]
			const qq = q.trim().toLowerCase()
			// 按发布时间倒序（最新在上）。
			//
			// 快照里的 items 是**各信源抓回来拼在一起**的，源与源之间没有先后关系，
			// 直接渲染会出现「下午的排在上、晚上的排在下」。所以这里统一按 time 排。
			//
			// time 是 RFC822（Wed, 25 Nov 2026 17:48:34 +0800），Date.parse 能直接吃；
			// 解析不出来的（将来换源可能出现别的格式）一律当 0，沉到最后，
			// 不因为一条脏数据把整页顺序打乱。
			const tsOf = (t) => {
				const s = String(t || '').trim()
				if (!s) return 0
				const v = Date.parse(s)
				return isNaN(v) ? 0 : v
			}
			const shown = items.filter((x) => {
				if (src && x.source !== src) return false
				if (onlySum && !x.summary) return false
				if (qq && !((x.title || '').toLowerCase().includes(qq) ||
					(x.summary || '').toLowerCase().includes(qq))) return false
				return true
			}).sort((a, b) => tsOf(b.time) - tsOf(a.time))
			const pageCount = Math.max(1, Math.ceil(shown.length / PAGE_SIZE))
			const pageRows = shown.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE)
			const gotoPage = (n) => setPage(Math.min(Math.max(0, n), pageCount - 1))
			const withSum = items.filter((x) => x.summary).length

			// 时间显示：各源的 time 格式不统一（RFC822 / ISO / 中文），
			// 这里只做「截断到可读」的轻处理，不强行解析 —— 解析错比不解析更误导。
			const fmtTime = (t) => {
				const s = String(t || '').trim()
				if (!s) return '—'
				// ISO: 2026-11-24T08:12:07+08:00 → 2026-11-24 08:12
				const iso = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/)
				if (iso) return iso[1] + ' ' + iso[2]
				// RFC822: Tue, 24 Nov 2026 08:12:07 +0800 → 11-24 08:12
				const rfc = s.match(/(\d{1,2})\s+([A-Za-z]{3})\s+(\d{4})\s+(\d{2}:\d{2})/)
				if (rfc) {
					const mons = { Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06',
						Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12' }
					const mm = mons[rfc[2]] || rfc[2]
					return mm + '-' + String(rfc[1]).padStart(2, '0') + ' ' + rfc[4]
				}
				return s.length > 24 ? s.slice(0, 24) : s
			}

			const head = h('div', { style: S.head },
				h('h1', { style: S.h1 }, '资讯雷达'),
				h('p', { style: S.sub },
					'RSS 订阅流：' + sources.length + ' 个信源，' + items.length + ' 条（' + withSum + ' 条带摘要）' +
					(snap && snap.fetchedAt ? '；最新采集 ' + snap.fetchedAt : '') +
					'。和「每日热榜」分开：这里是订阅的源发了什么，带正文摘要，可直接当写作素材。'),
				h('div', { style: S.stageHead },
					h('button', {
						style: Object.assign({}, pill, S.tabOn, { cursor: fetching ? 'default' : 'pointer' }),
						type: 'button', disabled: fetching, onClick: doFetch
					}, fetching ? '采集中…' : '手动采集订阅源'),
					h('label', {
						style: {
							display: 'inline-flex', alignItems: 'center', gap: '5px',
							fontSize: '12.5px', cursor: 'pointer', userSelect: 'none',
							color: 'var(--dsw-alias-label-secondary)'
						},
						title: '只显示带正文摘要的条目 —— 这些才是能直接当写作素材的'
					},
						h('input', { type: 'checkbox', checked: onlySum, onChange: (ev) => { setOnlySum(ev.target.checked); setPage(0) } }),
						'只看有摘要'),
					note ? h('span', {
						style: {
							marginLeft: 'auto', fontSize: '12px', whiteSpace: 'nowrap',
							color: note.indexOf('失败') >= 0 ? 'var(--dsw-alias-label-error, #c0392b)' : 'var(--dsw-alias-label-secondary)'
						}
					}, note) : null))

			if (loading) {
				return h('div', { style: { display: 'flex', flexDirection: 'column', minHeight: 0, flex: '1 1 auto' } },
					head, h('div', { style: S.body }, h('div', { style: S.placeholder }, '读取中…')))
			}

			if (!items.length) {
				return h('div', { style: { display: 'flex', flexDirection: 'column', minHeight: 0, flex: '1 1 auto' } },
					head,
					h('div', { style: S.body },
						h('div', { style: S.placeholder },
							'还没有订阅数据。点上面的【手动采集订阅源】抓一次。' +
							'订阅哪些源由 OPML 决定（user_sources.opml）。')))
			}

			const feedStat = (f) => {
				const s = feeds.find((x) => x.name === f)
				if (!s) return ''
				return s.ok ? ' · ' + s.count + ' 条' : ' · 抓取失败'
			}

			// 空结果提示单独算好，避免在 h() 的参数列表里塞三元表达式
			// （括号一多极难数对，之前就在这里错过两次）
			const emptyHint = shown.length
				? null
				: h('div', { style: S.placeholder }, '当前筛选下没有条目，换个信源或清掉搜索词。');

			return h('div', { style: { display: 'flex', flexDirection: 'column', minHeight: 0, flex: '1 1 auto' } },
				head,
				h('div', { style: S.body },
					// 信源筛选
					h('div', { style: Object.assign({}, S.stageHead, { marginTop: 0 }) },
						h('span', { style: S.stageName }, '信源'),
						h('button', {
							type: 'button',
							style: Object.assign({}, pill, (src === '' ? S.tabOn : S.tabOff)),
							onClick: () => { setSrc(''); setPage(0) }
						}, '全部 · ' + items.length),
						sources.map((f) => h('button', {
							key: f, type: 'button',
							style: Object.assign({}, pill, (src === f ? S.tabOn : S.tabOff)),
							onClick: () => { setSrc(f); setPage(0) }
						}, f + feedStat(f))),
						h('input', {
							style: Object.assign({}, S.search, { marginTop: 0, maxWidth: '200px', marginLeft: 'auto' }),
							placeholder: '搜标题或摘要…', value: q,
							onChange: (ev) => { setQ(ev.target.value); setPage(0) }
						})),
					// 卡片流：RSS 的核心价值是「摘要」，所以用卡片而不是表格
					h('div', {
						style: Object.assign({}, S.grid, {
							gridTemplateColumns: 'repeat(auto-fill, minmax(340px, 1fr))',
							marginTop: '10px'
						})
					}, pageRows.map((x) => newsRadarCard(x, fmtTime, props.onPick))),
					// 翻页条：只有一页时不渲染
					pageCount > 1
						? h('div', {
							style: {
								display: 'flex', gap: '8px', alignItems: 'center',
								justifyContent: 'center', padding: '12px 0 4px',
								fontSize: '12.5px', color: 'var(--dsw-alias-label-secondary)'
							}
						},
							h('button', {
								type: 'button', disabled: page === 0,
								style: Object.assign({}, S.mini, page === 0 ? { opacity: .45 } : null),
								onClick: () => gotoPage(page - 1)
							}, '上一页'),
							h('span', null, '第 ' + (page + 1) + ' / ' + pageCount + ' 页 · 共 ' + shown.length + ' 条'),
							h('button', {
								type: 'button', disabled: page >= pageCount - 1,
								style: Object.assign({}, S.mini, page >= pageCount - 1 ? { opacity: .45 } : null),
								onClick: () => gotoPage(page + 1)
							}, '下一页'))
						: null,
					emptyHint))
		}

		// ── 爆文库：已经跑出数据的文章，按平台分页签 ──
		// 信息架构照竞品「爆文库」：平台切换 → 一行筛选（日期 / 分类 / 排序 / 搜索 / 结果数）
		//   → 表格（名次 · 封面+标题+账号 · 热度 · 互动明细 · 发布于 · 操作）
		// **不抄会员墙**：数据全在本地缓存，点「原文」直达，不做付费解锁。
		// 今日头条暂不接：它只有关键词搜索接口、没有当日榜单，做出来是空壳，所以不摆死页签。
		//
		// 两个平台的缓存 key 分开存：字段名不一样（公众号是 readLabel/insee/share，
		// 小红书是 inter/like/collect），混在一个 key 里迟早串味。
		const GZH_STORE_KEY = 'dsh-workbench:gzh:hot'
		const XHS_STORE_KEY = 'dsh-workbench:xhs:hot'
		const EMPTY_VIRAL = { byDate: {}, dates: [], categories: [], fetchedAt: '', latest: '' }

		// 两个平台字段名不一样，用一张适配表把差异收在一处，表格只写一遍
		const VIRAL_SRC = {
			gzh: {
				label: '公众号爆文',
				api: '/api/workbench/gzh',
				store: GZH_STORE_KEY,
				note: '每天 18:30 同步前一天的 10w+ 榜单，覆盖 22 个分类；同一天重复采集结果不变，只在补抓时点按钮。',
				metricLabel: '阅读',
				metric: (r) => r.readLabel || fmtHot(r.hot),
				detailLabel: '互动（在看 · 赞 · 转）',
				detail: (r) => fmtHot(r.insee) + ' · ' + fmtHot(r.like) + ' · ' + fmtHot(r.share),
				rank: (r) => r.rank,
				catOf: (r) => (r.cats || [r.category]).filter(Boolean),
				slow: '采集中…（约 100 秒）',
				source: '数据源：红狐 · 公众号 10w+ 榜'
			},
			xhs: {
				label: '小红书爆文',
				api: '/api/workbench/xhs',
				store: XHS_STORE_KEY,
				note: '按日期给单日爆款榜，覆盖 25 个分类；数值是笔记累计互动（赞 + 藏 + 评 + 转）。',
				metricLabel: '互动',
				metric: (r) => fmtHot(r.inter || r.hot),
				detailLabel: '赞 · 藏 · 评',
				detail: (r) => fmtHot(r.like) + ' · ' + fmtHot(r.collect) + ' · ' + fmtHot(r.comment),
				rank: (r) => r.n || r.rank,
				catOf: (r) => (r.cats || [r.category]).filter(Boolean),
				slow: '采集中…（约 90 秒）',
				source: '数据源：红狐 · 小红书单日爆款'
			}
		}

		function loadViral(storeKey) {
			try {
				const raw = window.localStorage.getItem(storeKey)
				const one = raw ? JSON.parse(raw) : null
				return one && one.byDate ? one : EMPTY_VIRAL
			} catch (err) { return EMPTY_VIRAL }
		}
		// localStorage 只有 ~5 MB，而小红书 7 天全量是 8.3 MB、公众号也有几 MB，
		// 直接 setItem 会抛 QuotaExceededError（原来被 catch 吞了，等于**缓存从来没写成功过**）。
		// 所以本地只留「最近一天 × 热度前 200 条」当离线兜底；
		// 完整 7 天数据始终走 GET 接口实时读快照，日期选择器也由接口那份驱动。
		// 快照有 8 MB 级别（小红书 7 天 8399 行 = 8.3 MB），一次性塞给浏览器会：
		//   ① 卡住首屏（JSON.parse 8 MB 在主线程上是可见的停顿）；
		//   ② 撑爆 localStorage（配额 ~5 MB，setItem 直接抛 QuotaExceededError）。
		// 所以 GET 分两次：
		//   ?meta=1 → 只给 { dates, counts, fetchedAt }（几百字节）
		//   ?date=X → 只给这一天的行
		// 本地缓存只留最近一天的前 VIRAL_CACHE_ROWS 条，纯离线兜底。
		const VIRAL_CACHE_ROWS = 200
		const PAGE_SIZE = 50
		function trimViral(a) {
			const dates = (a.dates || []).slice().sort()
			const last = dates[dates.length - 1]
			if (!last) return a
			const rows = (a.byDate || {})[last] || []
			return {
				byDate: { [last]: rows.slice().sort((x, y) => (y.hot || 0) - (x.hot || 0)).slice(0, VIRAL_CACHE_ROWS) },
				dates: [last], categories: a.categories || [], fetchedAt: a.fetchedAt || '', latest: last
			}
		}
		function saveViral(storeKey, a) {
			try {
				window.localStorage.setItem(storeKey, JSON.stringify(trimViral(a)))
			} catch (err) {
				// 真写不进去就清掉旧值，别留一份过期的把人骗了
				try { window.localStorage.removeItem(storeKey) } catch (e2) { /* 什么都不做 */ }
			}
		}


		// ── 设置页 ──
		// 密钥只回打码值：界面只需要知道「配没配」，不需要明文。
		function SettingsPanel(props) {
			const [items, setItems] = React.useState(null)
			const [draft, setDraft] = React.useState({})
			const [busy, setBusy] = React.useState(false)
			const [msg, setMsg] = React.useState('')
			// 左侧导航当前选中的分组（2026-11-24 左右布局）。
			// 空串 = 还没点过，渲染时会落到「第一个有内容的组」。
			const [curGroup, setCurGroup] = React.useState('')

			// ── 公众号账号弹窗状态（2026-12-01 加）──
			//
			// ⚠️ **必须放在这里，不能放到下面业务代码中间**（踩过，白屏）：
			// 下面有一处 `if (!items) return h(...读取中…)` 的提前返回，
			// 首次渲染 items 还是 null 就走了那个 return，后面的 useState 根本不会执行；
			// 数据回来后的第二次渲染才执行 —— Hook 数量从 N 变成 N+2，
			// React 直接抛 "Rendered more hooks than during the previous render"（error #310）。
			// 规矩：**本组件所有 useState 都集中在函数最开头**，任何提前 return 之前。
			const [accBox, setAccBox] = React.useState(null)   // null | {slot}=修改
			const [accBusy, setAccBusy] = React.useState(false)
			// 保存失败的原文，直接显示在弹窗里（2026-12-01 加）：
			// 之前只弹 toast，用户看到「点保存没反应、弹窗也不关」，根本不知道是报错了。
			const [accErr, setAccErr] = React.useState('')

			// 支持两种筛选方式：
			//   group: 'image'            —— 单个工作台
			//   groups: ['gzh','image']   —— 多个工作台合并（公众号台既要自己的，也要生图项，
			//                                 因为它的「配图」流程要调 image-gen 出图）
			//   hideTextModel             —— 过滤掉 textModel* 那几项（只有生图台的润色/分镜用）
			// 都不传则显示全部。
			const groups = (props && props.groups) || null
			const group = (props && props.group) || ''
			const hideTextModel = !!(props && props.hideTextModel)

			// ── 会话清单（供 kind='session' 的下拉用）──
			//
			// 选项必须实时拉，不能写死在库里：会话随时会新增、改名、删除，
			// 存静态选项必然过期，而过期的选项会让用户「选了一个不存在的会话」
			// 却看不出来 —— 那比没有这个设置更糟。
			const [sessions, setSessions] = React.useState(null)
			const loadSessions = async () => {
				try {
					const remote = props && props.ctx && props.ctx.remote
					if (!remote || !remote.session || typeof remote.session.list !== 'function') {
						setSessions([])
						return
					}
					const listed = await remote.session.list({})
					const raw = (listed && listed.value && listed.value.items) || []
					const list = raw
						// 子会话和空白会话不能当投递目标：子会话是 Agent 自己派活的，
						// 空白会话还没有标题也没有上下文。
						.filter((s) => s && s.origin !== 'subagent' && s.blank !== true)
						.map((s) => ({
							sessionId: String(s.sessionId),
							title: sessionTitle(s) || String(s.sessionId).slice(0, 8),
							cwd: String(s.cwd || ''),
							running: sessionBusy(s),
							updatedAt: s.updatedAt || 0
						}))
						.sort((a, b) => b.updatedAt - a.updatedAt)
					setSessions(list)
				} catch (err) {
					setSessions([])
				}
			}
			React.useEffect(() => { loadSessions() }, [])

			// ── 角色清单（供 kind='character' 的缩略图选择器用）──
			//
			// 和会话一样必须实时拉，不能写死：角色库随时会加新角色（CH-019…），
			// 写死的选项会让用户「选不到刚建的角色」。
			//
			// 只在不含 character 项的设置页请求（绘图台不读它），
			// 避免每个设置页都白跑一次 Python（image-gen assets 约 300ms）。
			const [characters, setCharacters] = React.useState(null)
			// 当前正在为哪个设置项选角色（null = 弹窗没开）。
			// 存 key 而不是布尔：同一个账号区里可能有多个角色项，
			// 用布尔分不清「给哪一项选」。
			const [charPicking, setCharPicking] = React.useState(null)
			const [charQ, setCharQ] = React.useState('')
			React.useEffect(() => {
				if (!items) return
				if (!(items || []).some((x) => x.kind === 'character')) {
					setCharacters([])
					return
				}
				let alive = true
				apiGet('/api/workbench/image-assets').then((d) => {
					if (!alive) return
					const list = (((d || {}).categories || {}).characters || {}).items || []
					setCharacters(list.map((c) => ({
						id: String(c.id || ''),
						name: String(c.name || c.id || ''),
						role: String(c.role || ''),
						// img 是相对技能/图库根的路径，渲染时拼成资源路由
						img: String(c.img || ''),
					})))
				}).catch(() => { if (alive) setCharacters([]) })
				return () => { alive = false }
			}, [items])
			const load = async () => {
				try {
					let all = []
					if (groups && groups.length) {
						for (const g of groups) {
							const r = await apiGet('/api/workbench/settings?group=' + encodeURIComponent(g))
							all = all.concat((r && r.settings) || [])
						}
					} else {
						const r = await apiGet('/api/workbench/settings' + (group ? '?group=' + encodeURIComponent(group) : ''))
						all = (r && r.settings) || []
					}
					if (hideTextModel) all = all.filter((it) => !String(it.key).startsWith('textModel'))
					setItems(all)
				} catch (err) {
					setMsg('读取失败：' + String((err && err.message) || err))
				}
			}
			React.useEffect(() => { load() }, [group, hideTextModel, (groups || []).join(',')])

			const setVal = (k, v) => setDraft((d) => Object.assign({}, d, { [k]: v }))

			// 会话类配置的保存值转换。
			//
			// 后端 set-settings 有一条规矩：空字符串 = 「没填」，跳过不覆盖。
			// 那条规矩对密钥是对的（留空表示不改），但对「选哪个会话」是致命的：
			// 用户选过某个会话之后，就再也切不回「自动」了 ——
			// 选自动发的是空串，被跳过，库里的旧 sessionId 永远留着。
			// 后端已经留了 __CLEAR__ 这个显式清空标记，这里把「选自动」翻译成它。
			const saveValues = () => {
				const out = {}
				Object.keys(draft).forEach((k) => {
					const it = items && items.find((x) => x.key === k)
					const v = draft[k]
					if (it && it.kind === 'session' && String(v) === '') out[k] = '__CLEAR__'
					else out[k] = v
				})
				return out
			}

			const save = async () => {
				if (!Object.keys(draft).length) { setMsg('没有改动'); return }
				setBusy(true); setMsg('')
				try {
					const r = await apiPost('/api/workbench/settings', { values: saveValues() })
					if (r && r.ok === false) throw new Error(JSON.stringify(r.error || r))
					setDraft({})
					const sk = (r && r.skipped) || []
					setMsg('已保存 ' + ((r && r.updated) || 0) + ' 项'
						+ (sk.length ? '（' + sk.length + ' 项留空未改）' : ''))
					await load()
					if (props.onSaved) await props.onSaved()
				} catch (err) {
					setMsg('保存失败：' + String((err && err.message) || err))
				} finally { setBusy(false) }
			}

			if (!items) return h('div', { style: { padding: '24px 22px', color: 'var(--dsw-alias-label-secondary)' } },
				msg || '读取中…')

			const row = (it) => {
				const changed = Object.prototype.hasOwnProperty.call(draft, it.key)
				const cur = changed ? draft[it.key] : ''
				const val = changed ? cur : (it.value || '')
				const isBool = it.kind === 'bool'
				const isChannel = it.kind === 'channel'
				const isSession = it.kind === 'session'
				const isCharacter = it.kind === 'character'
				return h('div', { key: it.key, style: S.setRow },
					h('div', { style: S.setLabel },
						h('div', { style: { fontWeight: 560 } }, it.label),
						it.hint ? h('div', { style: S.setHint }, it.hint) : null,
						it.kind === 'secret' && it.hasValue && !changed
							? h('div', { style: S.setMasked }, '当前：' + (it.masked || ''))
							: null,
						// 配的会话已经不在列表里 —— 必须说出来。
						// 静默改投最近活跃会让用户以为设置还生效，实际早已失效。
						// 具体投给了谁由下面那行「当前实际会投给」说，这里只点出失效原因。
						it.kind === 'session' && val && sessions && !sessions.some((x) => x.sessionId === val)
							? h('div', { style: Object.assign({}, S.setHint, { color: 'var(--dsw-alias-label-warning, #b26a00)' }) },
								'原先指定的会话已不存在（' + String(val).slice(0, 8) + '…）')
							: null,
						// 把「实际会投给谁」直接摆出来。
						//
						// 为什么必须有这一行：这个设置最典型的失败不是「设错了」，
						// 而是「以为设了、其实没生效」—— 比如配的会话后来被删了，
						// 程序会静默改投最近活跃，而那个会话可能是任意一个。
						// 只显示一个下拉框，用户永远看不出到底投给了谁。
						it.kind === 'session' && sessions
							? (() => {
								const r = resolveTargetSession(sessions, val)
								if (!r) return null
								// 配了却没按配的走 = 需要提醒（配的会话没了）。
								// 没配时走最近活跃是正常行为，不该报警。
								const warn = !!val && r.how !== '设置里指定的会话'
								return h('div', {
									style: Object.assign({}, S.setHint, {
										marginTop: '2px',
										color: warn ? 'var(--dsw-alias-label-warning, #b26a00)' : 'var(--dsw-alias-label-secondary)'
									})
								}, '当前实际会投给：' + r.title + '（' + r.how + '）')
							})()
							: null,
						// 配了角色但角色库里已经找不到 —— 必须说出来。
						// 静默退回「不固定角色」会让用户以为配图还是那个角色，
						// 实际每张图都换脸，而且要过好几天才发现。
						it.kind === 'character' && val && characters && !characters.some((c) => c.id === val)
							? h('div', { style: Object.assign({}, S.setHint, { color: 'var(--dsw-alias-label-warning, #b26a00)' }) },
								'原先选的角色已不在角色库里（' + String(val) + '），请重选')
							: null
					),
					h('div', { style: S.setCtrl },
						isSession
							? h('select', {
								// 值要落在 options 里，否则浏览器「显示第一项、实际值不变」。
								// 这里多一层：存着的 sessionId 可能指向已被删除的会话，
								// 那就退到空值（=不指定），并在下面用一行提示说明，
								// 免得用户看着下拉像选中了、其实指向一个不存在的会话。
								value: (sessions || []).some((x) => x.sessionId === val) ? val : '',
								onChange: (e) => setVal(it.key, e.target.value),
								style: S.setInput,
								disabled: sessions === null
							},
								h('option', { key: '__auto', value: '' },
									sessions === null ? '读取会话列表…' : '不指定（用最近活跃的会话）'),
								...(sessions || []).map((x) => h('option', {
									key: x.sessionId, value: x.sessionId
								},
									// 标题 + 目录名 + 运行状态：光有标题分不清同名会话，
									// 加上目录名就能认出「哪个项目的那个会话」。
									x.title
									+ (x.cwd ? '　·　' + x.cwd.split(/[\\/]/).filter(Boolean).pop() : '')
									+ (x.running ? '　·　运行中' : '')
								))
							)
							: isChannel
							? h('select', {
								// 值要落在 options 里，否则浏览器会「显示第一项、实际值不变」——
								// 看起来选中了、其实没选中，用户会以为已经切过去了。
								// 老库里 textModel 可能存着已移除的 'dsh'，这里统一归到第一项，
								// 保存时就会把这个陈旧值真正写掉。
								value: (() => {
									const opts = (it.options && it.options.length)
										? it.options
										: [{ value: 'grsai' }, { value: 'openai' }]
									const cur = val || ''
									if (opts.some((o) => o.value === cur)) return cur
									return (opts[0] && opts[0].value) || 'grsai'
								})(),
								onChange: (e) => setVal(it.key, e.target.value),
								style: S.setInput
							},
								// 选项可以由后端按 key 指定（it.options），没指定就用生图那两个默认值。
								// 文本模型通道要的是「DSH / OpenAI 兼容」，和生图不一样，
								// 所以不能写死一份。
								...((it.options && it.options.length)
									? it.options.map((o) => h('option', { key: o.value, value: o.value }, o.label))
									: [
										h('option', { key: 'grsai', value: 'grsai' }, 'GRS AI（官方）'),
										h('option', { key: 'openai', value: 'openai' }, 'OpenAI 兼容（第三方中转）')
									])
							)
							: isCharacter
							? (() => {
								// 不再用 <select>（2026-11-28 改，用户要求）：
								// 角色是**看图认的**，光看名字「墨鱼 · Q版三视图（扁平）」
								// 和「墨鱼 · Q版三视图（3D）」分不出区别，得看缩略图。
								// 现在做成「当前角色的缩略图 + 名字」按钮，点开是缩略图网格。
								const cur = (characters || []).find((c) => c.id === val)
								return h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px' } },
									cur && cur.img
										? h('img', {
											src: '/api/workbench/image-asset?p=' + encodeURIComponent(cur.img) + '&from=skill',
											alt: cur.name,
											style: {
												width: '38px', height: '38px', borderRadius: '7px', flex: '0 0 auto',
												objectFit: 'cover', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 18%, transparent)'
											}
										})
										: null,
									h('button', {
										type: 'button',
										style: Object.assign({}, S.setInput, {
											cursor: 'pointer', textAlign: 'left',
											display: 'flex', alignItems: 'center', gap: '6px'
										}),
										disabled: characters === null,
										onClick: () => { setCharQ(''); setCharPicking(it.key) }
									},
										h('span', { style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
											characters === null
												? '读取角色库…'
												: (cur ? (cur.name + '　·　' + cur.id) : '不固定角色')),
										h('span', { style: { flex: '0 0 auto', opacity: 0.5, fontSize: '11px' } }, '▾')))
							})()
							: isBool
								? h('label', { style: { display: 'flex', alignItems: 'center', gap: '7px', cursor: 'pointer' } },
									h('input', {
										type: 'checkbox',
										checked: val === '1',
										// 不加「开启/关闭」文字：
										// 标签本身是「骨架要人工确认」，右边再写一个「关闭」，
										// 读者分不清关的是功能还是「人工确认」这件事，两个词还会互相矛盾。
										// 勾选状态自己就说明了开关，说明文字里也写了「开=…关=…」。
										onChange: (e) => setVal(it.key, e.target.checked ? '1' : '0')
									})
								)
							: it.kind === 'tracks'
								// 订阅赛道：多选 chip。值是「顿号分隔」的字符串 ——
								// 库里的 settings.value 是 TEXT，不是数组；
								// 用顿号而不是逗号，因为赛道名本身含空格（「AI 与科技」）。
								? (() => {
									// ⚠️ 用 val 不是 cur（2026-12-01 修）：
									// cur 只反映「用户这次改过的草稿值」，没改过时是空串；
									// 而 val 在没改过时回落到 it.value（已保存的值）。
									// 原来用 cur，导致修改账号时 chip 全是未选中 ——
									// 明明库里有赛道，界面上看着像没配。
									// 其它控件（bool 的 checked、character 的 value）都用 val，
									// 只有这里漏了。
									const picked = String(val || '').split('、').filter(Boolean)
									const toggle = (g) => {
										const next = picked.indexOf(g) >= 0
											? picked.filter((x) => x !== g)
											: picked.concat([g])
										setVal(it.key, next.join('、'))
									}
									const chip = (g) => {
										const on = picked.indexOf(g) >= 0
										return h('button', {
											key: g, type: 'button',
											style: {
												padding: '4px 11px', borderRadius: '999px',
												cursor: 'pointer', font: 'inherit', fontSize: '12.5px',
												border: '1px solid ' + (on
													? 'var(--dsw-alias-label-primary)'
													: 'color-mix(in srgb, var(--dsw-alias-label-primary) 22%, transparent)'),
												background: on
													? 'color-mix(in srgb, var(--dsw-alias-label-primary) 10%, transparent)'
													: 'transparent',
												color: on
													? 'var(--dsw-alias-label-primary)'
													: 'var(--dsw-alias-label-secondary)',
												fontWeight: on ? 650 : 400
											},
											onClick: () => toggle(g)
										}, g)
									}
									// 按 5 个一级分组显示：每组一个小标题 + 一行 chip。
									// 15 个平铺时看不出体系（「娱乐」和「情绪心理」什么关系？），
									// 分组后一眼看到 5 大类，也更容易判断"我该订哪几个"。
									return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '9px' } },
										TRACK_GROUPS.map((g) => h('div', { key: g.label },
											h('div', {
												style: {
													fontSize: '11px', fontWeight: 600, opacity: 0.55,
													marginBottom: '5px', whiteSpace: 'nowrap'
												}
											}, g.label),
											h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
												g.items.map(chip)))))
								})()
								: h('input', {
									type: it.kind === 'secret' ? 'password' : 'text',
									// value 用 val（2026-12-01 修，原来用 cur）：
									// cur 只在「这次改过」时有值，没改过就是空 ——
									// 于是修改账号时账号名/AppID 都显示空白，
									// 用户以为丢了，实际库里有。secret 仍留空
									// （密码不该回填，靠 placeholder 显示「已配置」）。
									value: it.kind === 'secret' ? cur : val,
									placeholder: it.kind === 'secret'
										? (it.hasValue ? '已配置，留空表示不改' : '未配置，请填写')
										: (it.value || ''),
									onChange: (e) => setVal(it.key, e.target.value),
									style: S.setInput
								})
					)
				)
			}

			const byKeys = (keys) => {
				const out = []
				keys.forEach((k) => {
					const it = items.find((x) => x.key === k)
					if (it) out.push(row(it))
				})
				return out
			}

			// 一个分组 = 标题 + 字段。**组里一个字段都没有就整组不渲染**，
			// 免得别的工作台进来看到一排空标题。
			// extra 用于微信那种「有说明文字 + 动态槽位」的组，不靠 keys 判断有没有内容。
			// 某个字段当前该显示成什么值 —— 草稿优先，其次已存值
			const valOf = (key) => {
				if (Object.prototype.hasOwnProperty.call(draft, key)) return draft[key]
				const it = items.find((x) => x.key === key)
				return it ? (it.value || '') : ''
			}

			// 一组配置。第三个参数 extra 是额外内容，第四个 visibleIf 控制整组显隐：
			//   visibleIf = { key: 'textModel', equals: 'openai' }
			// 含义：只有当 textModel 这个字段的当前值是 openai 时，这一组才显示。
			//
			// 为什么需要它：文本模型的「接口地址 / Key / 模型名」只在 OpenAI 兼容通道下生效，
			// DSH 通道下它们填了也没用。原来只靠 hint 说一句「只在下生效」，
			// 输入框照样摆在眼前，用户会以为要填 —— 这是界面在误导人。
			// scope：这一组配置「给谁用」的标识。渲染成标题右边的小字标签。
			//   { text: '绘图工作台', hint: '鼠标悬停看到的完整说明' }
			// 为什么要这个：设置合并成一个面板后，生图模型和文本模型并排放着，
			// 用户看不出谁在哪儿用。加个范围标签，比在每项下面写长句清楚。
			const section = (title, keys, extra, visibleIf, scope) => {
				if (visibleIf) {
					const cur = String(valOf(visibleIf.key) || '').toLowerCase()
					const want = String(visibleIf.equals || '').toLowerCase()
					if (visibleIf.notEquals) {
						if (cur === String(visibleIf.notEquals).toLowerCase()) return null
					} else if (cur !== want) {
						return null
					}
				}
				const rows = byKeys(keys)
				const extras = (extra || []).filter(Boolean)
				// 判空要看 rows 和 extras 两边：
				//   微信公众号这一组 keys 是空的（5 个账号由 wechatSlots() 动态生成），
				//   只看 rows 会让整组消失 —— 2026-11-14 踩过。
				//   但不能反过来让「什么都没有的空组」也渲出个空标题，
				//   所以 rows 和 extras 都空才 return null。
				if (!rows.length && !extras.length) return null
				return h('div', { key: 'sec-' + title },
					h('div', { style: S.setGroup },
						h('span', null, title),
						scope && scope.text
							? h('span', {
								style: S.setScope,
								title: scope.hint || scope.text
							}, scope.text)
							: null),
					...rows,
					...extras
				)
			}

			// ── 公众号账号：列表 + 新增/编辑弹窗（2026-12-01 改版）──
			//
			// 原来是把 1~5 个槽位的**全部字段**平铺在设置页里（名称/AppId/Secret/
			// 赛道/自动创作/配图角色），两个号就有十几行输入框，页面很长；
			// 而且槽位固定 5 个，第 6 个号无处可放。
			//
			// 现在：列表只显示摘要（名字、AppID、状态、赛道、角色），
			// 改配置点【修改】开弹窗，新增点【+ 新增账号】开同一个弹窗。
			// 账号数量不设上限；删除改成「禁用」——禁用只是不再参与自动创作、
			// 不出现在发布选号里，历史草稿与发布记录全部保留。

			/** 当前值（草稿优先，否则回落到已保存值）。 */
			const accVal = (slot, field) => {
				const k = 'wechat' + slot + field
				if (Object.prototype.hasOwnProperty.call(draft, k)) return draft[k]
				const it = items.find((x) => x.key === k)
				return it && it.hasValue ? '1' : ''
			}
			const accText = (slot, field) => {
				const k = 'wechat' + slot + field
				if (Object.prototype.hasOwnProperty.call(draft, k)) return draft[k]
				const it = items.find((x) => x.key === k)
				return (it && it.value) || ''
			}
			// 「这一项有没有配过」——**必须看 hasValue，不能看 value**（2026-12-01 修）。
			// AppSecret 是 secret 类型，get-settings 只回 masked（打码值），value 是空。
			// 原来用 accText().trim() 判断，secret 永远为空 → 两个配好的号全显示「缺凭据」。
			const accHas = (slot, field) => {
				const k = 'wechat' + slot + field
				if (Object.prototype.hasOwnProperty.call(draft, k)) return !!String(draft[k] || '').trim()
				const it = items.find((x) => x.key === k)
				return !!(it && it.hasValue)
			}
			const accDisabled = (slot) => accVal(slot, 'Disabled') === '1'
			const accReady = (slot) => accHas(slot, 'AppId') && accHas(slot, 'AppSecret')

			/** 列表要显示哪些槽：**有名字或有 AppID** 才算一个真实账号。 */
			const accSlots = () => {
				const out = []
				// 判据（2026-12-01 修）：光「存在 wechat{N}AppId 这一行」不够 ——
				// init-settings 旧版预置过 wechat1~5 的空行，直接按行判断会把
				// 3/4/5 三个从没配过的空槽也列出来，界面上凭空多出「账号 3、4、5」。
				// 现在要求 name 或 appId 至少有一个真值。
				items.forEach((x) => {
					const m = /^wechat(\d+)(Name|AppId)$/.exec(x.key || '')
					if (!m) return
					const has = String(x.value || '').trim()
					if (!has) return
					const n = Number(m[1])
					if (out.indexOf(n) < 0) out.push(n)
				})
				return out.sort((a, b) => a - b)
			}

			/** 新增账号：**只打开空白弹窗，不写库**（2026-12-01 改）。
			 *
			 * 原来点一下就调 account-add 建槽位，于是「点了新增又关掉」会留下一个
			 * 空壳账号（默认名「新账号」、AppId 全空），越积越多。
			 * 现在改成「点新增 = 开一张空白表单」，真正的写库发生在弹窗里的【保存】。
			 * 关掉弹窗就等于什么都没发生。 */
			const addAccount = () => {
				setAccErr('')
				setAccBox({ slot: 0, isNew: true })   // slot=0 表示还没分配槽号
			}

			/** 禁用 / 启用：只翻一个开关，不删任何数据。 */
			const toggleAccount = async (slot) => {
				const next = accDisabled(slot) ? '' : '1'
				setAccBusy(true)
				try {
					const r = await apiPost('/api/workbench/settings', {
						action: 'account-set', slot,
						values: { ['wechat' + slot + 'Disabled']: next }
					})
					if (!r || r.ok === false) throw new Error((r && r.error) || '保存失败')
					await load()
					if (props.onToast) props.onToast(next ? '已禁用（历史数据保留）' : '已启用')
				} catch (e) {
					if (props.onToast) props.onToast('操作失败：' + String((e && e.message) || e))
				} finally { setAccBusy(false) }
			}

			const accCard = (slot) => {
				const name = accText(slot, 'Name').trim() || ('账号 ' + slot)
				const appId = accText(slot, 'AppId').trim()
				const tracks = accText(slot, 'Tracks').trim()
				const ch = accText(slot, 'Character').trim()
				const off = accDisabled(slot)
				const ready = accReady(slot)
				return h('div', {
					key: 'acc' + slot,
					style: {
						border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 16%, transparent)',
						borderLeft: '3px solid ' + (off ? 'var(--dsw-alias-label-secondary)'
							: (ready ? '#1a7f37' : '#b54708')),
						borderRadius: '9px', padding: '10px 12px', marginBottom: '8px',
						opacity: off ? .62 : 1
					}
				},
					h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
						h('span', { style: { fontSize: '13px', fontWeight: 650 } }, name),
						h('span', {
							style: {
								fontSize: '10.5px', padding: '1px 7px', borderRadius: '999px',
								border: '1px solid currentColor',
								color: off ? 'var(--dsw-alias-label-secondary)' : (ready ? '#1a7f37' : '#b54708')
							}
						}, off ? '已禁用' : (ready ? '已配置' : '缺凭据')),
						h('span', { style: { marginLeft: 'auto', display: 'flex', gap: '6px' } },
							h('button', {
								type: 'button', style: { padding: '3px 10px', borderRadius: '7px', font: 'inherit', fontSize: '11.5px', cursor: 'pointer', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 24%, transparent)', background: 'transparent', color: 'inherit' }, disabled: accBusy,
								onClick: () => { setAccErr(''); setAccBox({ slot }) }
							}, '修改'),
							h('button', {
								type: 'button', style: { padding: '3px 10px', borderRadius: '7px', font: 'inherit', fontSize: '11.5px', cursor: 'pointer', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 24%, transparent)', background: 'transparent', color: 'inherit' }, disabled: accBusy,
								onClick: () => toggleAccount(slot)
							}, off ? '启用' : '禁用'))),
					h('div', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)', marginTop: '5px' } },
						appId ? ('AppID ' + appId) : 'AppID 未填'),
					tracks ? h('div', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)', marginTop: '2px' } },
						'赛道：' + tracks) : null,
					ch ? h('div', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)', marginTop: '2px' } },
						'配图角色：' + ch) : null)
			}

			const wechatSlots = () => {
				const slots = accSlots()
				return [
					h('div', {
						key: 'accHead',
						style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '10px' }
					},
						h('div', { style: { fontSize: '12.5px', fontWeight: 650 } },
							'公众号账号（' + slots.length + '）'),
						h('button', {
							type: 'button', style: { padding: '3px 10px', borderRadius: '7px', font: 'inherit', fontSize: '11.5px', cursor: 'pointer', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 24%, transparent)', background: 'transparent', color: 'inherit' }, disabled: accBusy,
							onClick: addAccount
						}, '+ 新增账号')),
					slots.length
						? h('div', null, slots.map(accCard))
						: h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' } },
							'还没有公众号账号，点【+ 新增账号】添加。')
				]
			}

			// 设置项按「左侧导航分组」组织（2026-11-24 改左右布局）。
			//
			// 为什么改：原来 10 个 section 一路往下堆，页面拉得很长，
			// 找某一项要滚很久，而且看不出「这些配置是给谁用的」。
			// 现在按用途分 6 组，左侧点组名、右侧只显示该组，跟 DSH 自己的设置页一致。
			//
			// 分组原则：**按「用户想改什么」分，不按「数据在哪张表」分**。
			//   · 采集源：红狐密钥（热榜/爆文库/违禁词都靠它）
			//   · 基础配置：日常行为（骨架确认、素材保留天数）+ 自动化（采完自动干啥、每天自动干啥）
			//   · 公众号账号：投递会话 + 公众号账号
			//   · 生图模型：生图 + 文本模型（这两组只被绘图台用，合在一起才说得通）
			const NAV = [
				{ key: 'source', label: '采集源', icon: 'M4 5h12v10H4zM7 8h6M7 11h4' },
				{ key: 'basic', label: '基础配置', icon: 'M9 7a2 2 0 100 4 2 2 0 000-4zM9 3v2M9 13v2M3 9h2M13 9h2' },
				{ key: 'wechat', label: '公众号账号', icon: 'M4 6h12v8H4zM4 9h12' },
				{ key: 'image', label: '生图模型', icon: 'M3 5h12v10H3zM3 12l3-3 3 3 2-2 4 4' },
			]

			// 每组的渲染函数。放在这里而不是 return 里，
			// 是为了「先算出有哪几组有内容，再决定导航显示哪几个」——
			// 绘图台只拿到 group=image 的项，其余组渲染出来是空的，
			// 空组不该出现在导航里（点了会看到一片空白，像坏了）。
			const GROUPS = {
				source: () => [
					section('Redfox（热榜 / 爆文库）', ['redfoxKey'])
				],
				// 基础配置 = 行为 + 自动化。
				// 为什么把「创作」那组并进来：它只有两项（骨架确认、素材保留天数），
				// 却单独占一个导航位，左边列出四个项、其中一个点进去只有两行，失衡。
				// 这两项本质也是「工作台的基础行为」，跟下面的自动化开关同类。
				basic: () => [
					// 投递目标（关联会话）—— 2026-11-24 从「公众号账号」移过来。
					// 它决定的不是「用哪个公众号」，而是「指令投给哪个会话」，
					// 属于工作台的基础投递行为，跟下面的自动化开关同类。
					section('投递目标', ['targetSessionId'],
						[],
						null,
						{ text: '关联会话', hint: '工作台的选题、写作、配图、发布指令都投给这个会话；留空则用最近活跃的会话' }),
					section('行为', ['confirmSkeleton', 'materialKeepDays']),
					// 选题自动生成：开关 + 订阅赛道 + 每次取几条。
					section('选题自动生成', ['autoTopicEnabled', 'topicTracks', 'autoTopicCount']),
					// 每日自动创作：会连跑十几分钟，风险与成本跟「生成选题」不是一个量级，单列。
					section('每日自动创作',
						['autoWriteEnabled', 'autoWriteTime'],
						[],
						null,
						{ text: '自动跑到「已排版」，不配图、不入草稿箱、不群发',
						  hint: '开启后每天定时采集热榜 → 生成选题 → 按账号订阅赛道各挑 1 篇最优 → 写稿排版。'
							+ '停在「已排版」等你检查后手工配图。账号订阅在「公众号账号」里配置。' })
				],
				wechat: () => [
					section('微信公众号', [], [
						h('div', { style: Object.assign({}, S.setHint, { margin: '0 0 4px' }) },
							'填了 AppID 和 AppSecret 的账号才算启用，其余留空即可。'),
						...wechatSlots()
					])
				],
				image: () => [
					section('生图', ['imageChannel', 'imageBaseUrl', 'imageModel', 'imageModelKey', 'imageConcurrency', 'imageRetries'],
						[],
						null,
						{ text: '共用 · 出图', hint: '公众号工作台的「配图」和绘图工作台出图，都读这一组。改一次两边都生效' }),
					// 三项**始终显示**，不用 visibleIf 挂条件。
					// 2026-11-16 踩过：DSH 通道移除后老库里 textModel 还存着 'dsh'，
					// <select> 找不到匹配项会显示第一项（=OpenAI 兼容），
					// 于是 visibleIf 按真实值 dsh 判断不通过 → 下面三项被藏起来，
					// 而下拉又只剩一项 → 选不中别的 → 用户被卡死。
					section('文本模型', ['textModel'],
						[],
						null,
						{ text: '仅绘图台 · 文字功能', hint: '绘图工作台的「主题润色」和「AI 智能分镜」用这一组。公众号写作不用它，走 DSH 主对话模型' }),
					section('文本模型 · OpenAI 兼容配置',
						['textModelBaseUrl', 'textModelModel', 'textModelKey'],
						[],
						null,
						{ text: '仅绘图台 · 文字功能', hint: '同上：只在绘图工作台的润色/分镜里生效' })
				]
			}

			// 先渲染一遍，得到「有内容的组」，导航只显示这些。
			const rendered = {}
			NAV.forEach((n) => {
				rendered[n.key] = (GROUPS[n.key] ? GROUPS[n.key]() : []).filter(Boolean)
			})
			const navItems = NAV.filter((n) => (rendered[n.key] || []).length > 0)
			// 当前选中的组：用户点过就以点击为准；否则落在第一个有内容的组。
			// 不能写死 'source' —— 绘图台的设置页里没有红狐那组，写死会打开就是空白。
			const activeKey = navItems.some((n) => n.key === curGroup)
				? curGroup
				: (navItems[0] ? navItems[0].key : '')

			return h(React.Fragment, null,
				h('div', { style: { display: 'flex', minHeight: 0, flex: '1 1 auto' } },
				// ── 左栏：分组导航 ──
				h('div', { style: S.setNav },
					h('div', { style: S.setNavTitle }, '设置'),
					navItems.map((n) => h('button', {
						key: n.key,
						type: 'button',
						style: Object.assign({}, S.setNavItem, activeKey === n.key ? S.setNavItemOn : null),
						onClick: () => setCurGroup(n.key)
					},
						h('svg', {
							width: 15, height: 15, viewBox: '0 0 18 18', fill: 'none',
							style: { flex: '0 0 auto', opacity: 0.8 }
						}, h('path', {
							d: n.icon, stroke: 'currentColor', strokeWidth: 1.5,
							strokeLinecap: 'round', strokeLinejoin: 'round'
						})),
						h('span', null, n.label)))),

				// ── 右栏：当前组内容 + 顶部保存条 ──
				h('div', { style: { flex: '1 1 auto', minWidth: 0, display: 'flex', flexDirection: 'column' } },
					// 保存条放右侧顶部（2026-11-24 从左栏移过来）：
					// 用户改完配置视线在右侧内容上，按钮就在手边，不用跨到左边找。
					h('div', { style: S.setTopBar },
						h('div', { style: { fontSize: '13px', fontWeight: 650 } },
							(navItems.find((n) => n.key === activeKey) || {}).label || ''),
						h('div', { style: { display: 'flex', gap: '10px', alignItems: 'center', marginLeft: 'auto' } },
							msg ? h('span', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' } }, msg) : null,
							// 公众号账号这一组**不显示全局保存按钮**（2026-12-01）：
							// 这里的每个操作（新增/修改/禁用/启用）本身就是一次完整提交，
							// 弹窗里点了【保存】就已经写库了。再留一个「保存」在上头，
							// 会让人以为改完还得再点一次，反而不知道该信哪个。
							// 其余分组（采集源/基础配置/生图模型）仍是「改完统一保存」的模型，
							// 所以只在这一组隐藏，不是全局去掉。
							activeKey === 'wechat' ? null : h('button', {
								type: 'button', disabled: busy || !Object.keys(draft).length,
								onClick: save, style: S.setSave
							}, busy ? '保存中…' : '保存'))),
					// 内容区自己滚，保存条固定在上方不被带走
					h('div', { style: { flex: '1 1 auto', overflow: 'auto', padding: '4px 26px 32px' } },
						(rendered[activeKey] || []).length
							? (rendered[activeKey] || [])
							: h('div', { style: { color: 'var(--dsw-alias-label-secondary)', fontSize: '13px' } },
								'这个分组下没有可配置项。')))),
				// ── 角色选择弹窗（2026-11-28 加）──
				// 为什么不用下拉：角色是看图认的。「墨鱼·扁平」和「墨鱼·3D」
				// 光看名字分不出，必须看到缩略图才知道哪个是哪个。
				charPicking ? (function () {
					const q = charQ.trim().toLowerCase()
					const list = (characters || []).filter((c) => !q
						|| c.name.toLowerCase().includes(q)
						|| c.id.toLowerCase().includes(q)
						|| (c.role || '').toLowerCase().includes(q))
					// 当前值：读草稿里没改过就用库里的值
					const curVal = Object.prototype.hasOwnProperty.call(draft, charPicking)
						? draft[charPicking]
						: (((items || []).find((x) => x.key === charPicking) || {}).value || '')
					return h('div', { style: S.charMaskTop, onClick: () => setCharPicking(null) },
						h('div', { style: S.charBox, onClick: (e) => e.stopPropagation() },
							h('div', { style: S.charHead },
								h('div', { style: { fontSize: '14px', fontWeight: 700 } }, '选择配图角色'),
								h('button', {
									type: 'button', style: S.charClose,
									onClick: () => setCharPicking(null)
								}, '✕')),
							h('div', { style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)' } },
								'选定后，这个号的**封面和正文图都用这只角色**。留空=不固定。'),
							h('input', {
								style: Object.assign({}, S.setInput, { marginTop: '10px' }),
								placeholder: '搜索编号 / 名称 / 用途…', value: charQ,
								onChange: (e) => setCharQ(e.target.value)
							}),
							h('div', { style: S.charGrid },
								// 「不固定」永远排第一，且带明确的空状态样式
								h('button', {
									type: 'button',
									style: Object.assign({}, S.charCard, !curVal ? S.charCardOn : null),
									onClick: () => { setVal(charPicking, ''); setCharPicking(null) }
								},
									h('div', { style: Object.assign({}, S.charThumb, { display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)' }) }, '不固定'),
									h('div', { style: S.charName }, '不固定角色'),
									h('div', { style: S.charMeta }, '—')),
								list.map((c) => h('button', {
									key: c.id, type: 'button',
									style: Object.assign({}, S.charCard, curVal === c.id ? S.charCardOn : null),
									title: c.role || c.name,
									onClick: () => { setVal(charPicking, c.id); setCharPicking(null) }
								},
									c.img
										? h('img', {
											style: S.charThumb, loading: 'lazy', alt: c.name,
											src: '/api/workbench/image-asset?p=' + encodeURIComponent(c.img) + '&from=skill'
										})
										: h('div', { style: Object.assign({}, S.charThumb, { display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' }) }, '无图'),
									h('div', { style: S.charName }, c.name),
									h('div', { style: S.charMeta }, c.id))),
								!list.length
									? h('div', { style: { gridColumn: '1 / -1', padding: '20px', textAlign: 'center', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' } },
										characters === null ? '读取角色库…' : '没有匹配的角色')
									: null)))
				})() : null,

				// ── 公众号账号编辑弹窗（2026-12-01 加）──
				// 新增和「修改」共用这一个。字段直接复用设置页的 row( ) 渲染，
				// 保证弹窗里能改的项和原来平铺时完全一样（含赛道 chip、配图角色），
				// 不另写一套表单 —— 两套必然漂移。
				accBox ? (function () {
					// 变量名不叫 slot：client.js 别处有同名声明，check-tdz.py 会误报成
					// 「先用后声明」（该类误报基线 16 个，不再添新的）。
					const accSlot = accBox.slot
					// 新增模式（accBox.isNew）**还没分配槽号**，表单自己渲染三个输入框；
					// 编辑模式复用设置页的 row() —— 赛道 chip、配图角色这些特殊控件
					// 只有它有，另写一套必然漂移。
					const isNewAcc = !!accBox.isNew
					const els = []
					if (isNewAcc) {
						// 新增模式：**和修改用同一批控件**，只是字段名换成 new* 前缀。
						// 2026-12-01 修：上一版为了「简单」只给了三个输入框，把赛道、
						// 自动创作、配图角色都砍了 —— 用户想一次配好就没法填。
						// 现在构造虚拟 item 喂给 row()，赛道 chip / 角色弹窗 / 开关全部复用，
						// 两套表单长得一样，不会漂移。
						const virt = (field, kind, label, hint) => ({
							key: 'new' + field, kind, label, hint,
							value: draft['new' + field] || '', hasValue: false
						})
						els.push(row(virt('Name', 'text', '账号名', '显示用，比如「墨鱼图解」')))
						els.push(row(virt('AppId', 'text', 'AppID', '公众号后台 → 开发 → 基本配置')))
						els.push(row(virt('AppSecret', 'secret', 'AppSecret', '注意 IP 白名单')))
						els.push(row(virt('Tracks', 'tracks', '订阅赛道', '这个号每天写哪些赛道')))
						els.push(row(virt('AutoWrite', 'bool', '参与每日自动创作', '勾上=每天自动跑')))
						els.push(row(virt('Character', 'character', '配图角色', '封面和正文图都用它')))

					} else {
						;['Name', 'AppId', 'AppSecret', 'Tracks', 'AutoWrite', 'Character'].forEach((f) => {
							const it = items.find((x) => x.key === 'wechat' + accSlot + f)
							if (it) els.push(row(it))
						})
					}
					const clearNew = () => setDraft((d) => {
						const n = Object.assign({}, d)
						Object.keys(n).forEach((k) => { if (k.indexOf('new') === 0) delete n[k] })
						return n
					})
					return h('div', { style: S.charMask, onClick: () => setAccBox(null) },
						h('div', {
							style: Object.assign({}, S.charBox, { width: '560px', maxHeight: '82vh' }),
							onClick: (e) => e.stopPropagation()
						},
							h('div', { style: S.charHead },
								h('div', { style: { fontSize: '14px', fontWeight: 700 } },
									isNewAcc ? '新增公众号账号'
										: ('修改账号 · ' + (accText(accSlot, 'Name').trim() || ('账号 ' + accSlot)))),
								h('button', {
									type: 'button', style: S.charClose,
									onClick: () => setAccBox(null)
								}, '✕')),
							h('div', { style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', marginBottom: '12px' } },
								isNewAcc
									? '填好账号名、AppID、AppSecret，点【保存】才会真正创建。点取消 = 什么都不做。'
									: '改完点下面的【保存】写入。保存后账号立刻生效。'),
							h('div', { style: { overflow: 'auto', maxHeight: '58vh', paddingRight: '4px' } }, els),
							// 保存失败原因（2026-12-01 加）：不显示的话用户只看到「点保存没反应」
							accErr ? h('div', {
								style: {
									marginTop: '10px', padding: '8px 11px', borderRadius: '8px',
									fontSize: '12px', lineHeight: '1.55',
									color: '#b42318',
									background: 'color-mix(in srgb, #b42318 8%, transparent)',
									border: '1px solid color-mix(in srgb, #b42318 30%, transparent)'
								}
							}, '保存失败：' + accErr) : null,
							h('div', { style: { display: 'flex', gap: '10px', justifyContent: 'flex-end', marginTop: '14px' } },
								h('button', {
									type: 'button',
									style: { padding: '6px 16px', borderRadius: '8px', font: 'inherit', fontSize: '12.5px', cursor: 'pointer', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 24%, transparent)', background: 'transparent', color: 'inherit' },
									onClick: () => { clearNew(); setAccBox(null) }
								}, '取消'),
								h('button', {
									type: 'button', disabled: accBusy,
									style: { padding: '6px 16px', borderRadius: '8px', font: 'inherit', fontSize: '12.5px', fontWeight: 650, cursor: 'pointer', border: 'none', background: 'var(--dsw-alias-label-primary)', color: 'var(--dsw-alias-bg-layer-1)' },
									onClick: async () => {
										setAccErr('')
										setAccBusy(true)
										try {
											if (isNewAcc) {
												// ★ 只有这一步才真正建槽位（2026-12-01 改）
												const name = String(draft.newName || '').trim()
												const appId = String(draft.newAppId || '').trim()
												const secret = String(draft.newAppSecret || '').trim()
												if (!name) throw new Error('请填账号名')
												if (!appId) throw new Error('请填 AppID')
												if (!secret) throw new Error('请填 AppSecret')
												const r1 = await apiPost('/api/workbench/settings', { action: 'account-add', name })
												if (!r1 || r1.ok === false) throw new Error((r1 && r1.error) || '创建失败')
												// 把新增表单里填的全部字段一次写进新槽位
												// （赛道 / 自动创作 / 配图角色也在内 —— 上一版只写了两个凭据，
												//  用户在新增时选的赛道和角色就白填了）。
												const o = {}
												;['Name', 'AppId', 'AppSecret', 'Tracks', 'AutoWrite', 'Character'].forEach((f) => {
													const v = draft['new' + f]
													if (v !== undefined && v !== null && String(v) !== '') {
														o['wechat' + r1.slot + f] = String(v)
													}
												})
												o['wechat' + r1.slot + 'AppId'] = appId
												o['wechat' + r1.slot + 'AppSecret'] = secret
												const r2 = await apiPost('/api/workbench/settings', {
													action: 'account-set', slot: r1.slot, values: o
												})
												if (!r2 || r2.ok === false) throw new Error((r2 && r2.error) || '保存失败')

												clearNew()
												await load()
												setAccBox(null)
												if (props.onToast) props.onToast('账号已创建')
											} else {
												const vals = {}
												Object.keys(draft).forEach((k) => {
													if (k.indexOf('wechat' + accSlot) === 0) vals[k] = draft[k]
												})
												if (!Object.keys(vals).length) { setAccBox(null); return }
												const r = await apiPost('/api/workbench/settings', {
													action: 'account-set', slot: accSlot, values: vals
												})
												if (!r || r.ok === false) throw new Error((r && r.error) || '保存失败')
												setDraft((d) => {
													const n = Object.assign({}, d)
													Object.keys(n).forEach((k) => { if (k.indexOf('wechat' + accSlot) === 0) delete n[k] })
													return n
												})
												await load()
												setAccBox(null)
												if (props.onToast) props.onToast('账号已保存')
											}
										} catch (e) {
											// 保存失败时**不关弹窗**（让用户能改了重试），
											// 但必须把原因说清楚 —— 只弹一个 toast 很容易被忽略，
											// 用户看到的是「点了没反应」，反而更难查（踩过）。
											const msg = String((e && e.message) || e)
											setAccErr(msg)
											if (props.onToast) props.onToast('保存失败：' + msg)
										} finally { setAccBusy(false) }
									}
								}, accBusy ? '保存中…' : '保存'))))
				})() : null)
		}

		function ViralLibrary(props) {
			const [plat, setPlat] = React.useState('gzh')
			// 每个平台各自一份：meta（日期/条数）+ 当前这一天的行
			const [cache, setCache] = React.useState(() => ({
				gzh: loadViral(GZH_STORE_KEY), xhs: loadViral(XHS_STORE_KEY)
			}))
			const [meta, setMeta] = React.useState({ gzh: null, xhs: null })
			const [rowsByDate, setRowsByDate] = React.useState({ gzh: {}, xhs: {} })
			const [busy, setBusy] = React.useState(false)
			const [loading, setLoading] = React.useState(false)
			const [note, setNote] = React.useState('')
			const [day, setDay] = React.useState('')
			const [cat, setCat] = React.useState('全部')
			const [sortBy, setSortBy] = React.useState('hot')
			const [q, setQ] = React.useState('')
			const [page, setPage] = React.useState(0)
			const listTop = React.useRef(null)
			const rowState = props.rowState || {}
			const pending = props.pending || {}

			const cfg = VIRAL_SRC[plat]
			const arch = cache[plat] || EMPTY_VIRAL
			const m = meta[plat]
			const dates = ((m && m.dates) || arch.dates || []).slice().sort()
			const counts = (m && m.counts) || {}
			const fetchedAt = (m && m.fetchedAt) || arch.fetchedAt || ''
			const latest = (m && m.latest) || arch.latest || ''
			const dayKey = day && dates.indexOf(day) >= 0 ? day
				: (latest && dates.indexOf(latest) >= 0 ? latest : (dates[dates.length - 1] || ''))
			// 优先用接口取回的那一天；接口没回来之前先用本地缓存顶一下
			const rows = (rowsByDate[plat] && rowsByDate[plat][dayKey]) || (arch.byDate || {})[dayKey] || []

			// 取元信息（日期 + 每天条数），几百字节
			const loadMeta = (key) => apiGet('/api/workbench/' + key + '?meta=1').then((d) => {
				if (!d || !d.ok || !d.meta) return
				setMeta((prev) => Object.assign({}, prev, { [key]: d.meta }))
			}).catch(() => { /* 没采过就用空态 */ })

			React.useEffect(() => { loadMeta('gzh'); loadMeta('xhs') }, [])

			// 换平台 / 换日期才去取那一天的明细
			React.useEffect(() => {
				if (!dayKey) return
				if (rowsByDate[plat] && rowsByDate[plat][dayKey]) return
				let alive = true
				setLoading(true)
				apiGet('/api/workbench/' + plat + '?date=' + encodeURIComponent(dayKey)).then((d) => {
					if (!alive || !d || !d.ok || !Array.isArray(d.rows)) return
					setRowsByDate((prev) => Object.assign({}, prev, {
						[plat]: Object.assign({}, prev[plat], { [dayKey]: d.rows })
					}))
					if (d.meta) setMeta((prev) => Object.assign({}, prev, { [plat]: d.meta }))
					// 顺手把这一天存进本地缓存，离线时还能看见（trimViral 会截断）
					setCache((prev) => {
						const next = Object.assign({}, prev, {
							[plat]: { byDate: { [dayKey]: d.rows }, dates: [dayKey], categories: [], fetchedAt: (d.meta && d.meta.fetchedAt) || '', latest: dayKey }
						})
						saveViral(VIRAL_SRC[plat].store, next[plat])
						return next
					})
				}).catch(() => { /* 取不到就空着 */ }).finally(() => { if (alive) setLoading(false) })
				return () => { alive = false }
			}, [plat, dayKey])

			// 一次采过去 7 天（2026-11-20 改）
			//
			// 为什么原来是 1 天：doFetch 传的是空对象，脚本 `days = opts.get("days") or 1`
			// 就取默认 1，只抓昨天。结果是日期选择器里除昨天外全是 0 篇，
			// 用户想回看前几天的榜单根本看不到。
			//
			// 脚本侧本来就支持 7 天（KEEP_DAYS=7），而且按 pid 增量合并：
			// 同一篇文章在多天/多分类里出现只算一条，重复采集不会重复插入。
			// 所以这里只要把 days 传进去就够了。
			const VIRAL_FETCH_DAYS = 7
			const doFetch = async () => {
				setBusy(true); setNote('')
				try {
					const r = await apiPost(cfg.api, { days: VIRAL_FETCH_DAYS })
					// 提示要说清「跳过了几天」——不然用户看到日期没变会以为没采到。
					// 跳过是省钱：已有数据的日期不再请求接口（按次计费）。
					const sk = (r && r.snapshot && r.snapshot.skipped) || []
					const days = (r && r.snapshot && (r.snapshot.dates || []).length) || 0
					setNote(r && r.ok
						? '已采 ' + VIRAL_FETCH_DAYS + ' 天窗口 · 库里 ' + days + ' 天有数据' +
						  (sk.length ? ' · 跳过 ' + sk.length + ' 天（已有数据，省积分）' : '') +
						  ' · ' + ((r.snapshot && r.snapshot.fetchedAt) || '')
						: '采集失败：' + String((r && r.error) || '未知原因'))
					if (r && r.ok) {
						// 采完不要整份塞进 state，只重新拉元信息 + 回到最新一天
						setRowsByDate((prev) => Object.assign({}, prev, { [plat]: {} }))
						setDay(''); setCat('全部'); setQ('')
						await loadMeta(plat)
					}
				} catch (err) {
					setNote('采集失败：' + String((err && err.message) || err))
				} finally { setBusy(false) }
			}

			const pill = { padding: '4px 11px', borderRadius: '999px', cursor: 'pointer', font: 'inherit', fontSize: '12.5px', background: 'transparent' }
			const sel = {
				padding: '5px 9px', borderRadius: '8px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)',
				background: 'var(--dsw-alias-bg-layer-1)', color: 'inherit', font: 'inherit', fontSize: '12.5px', outline: 'none'
			}

			const catOptions = ['全部'].concat(
				[...new Set(rows.flatMap((r) => cfg.catOf(r)))].sort((a, b) => {
					const pa = (a === '总排名' || a === '综合全部') ? -1 : 0
					const pb = (b === '总排名' || b === '综合全部') ? -1 : 0
					return pa - pb || a.localeCompare(b, 'zh')
				}))
			const qq = q.trim().toLowerCase()
			const filtered = rows
				.filter((r) => cat === '全部' || cfg.catOf(r).indexOf(cat) >= 0)
				.filter((r) => !qq || (r.title || '').toLowerCase().includes(qq) || (r.account || '').toLowerCase().includes(qq))
				.sort((a, b) => sortBy === 'time'
					? String(b.publicTime || '').localeCompare(String(a.publicTime || ''))
					: (b.hot || 0) - (a.hot || 0))

			// 小红书一天就有 1200 行（25 分类 × 50 条），全渲染会让滚动卡顿，
			// 所以分页。翻页后回到顶部，否则用户以为没反应。
			const pageRows = filtered.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE)
			const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
			const gotoPage = (n) => {
				setPage(Math.min(Math.max(0, n), pageCount - 1))
				if (listTop.current) listTop.current.scrollTop = 0
			}

			// 爆文行 → 生成选题的形状（与热榜行同构，所以直接复用 props.onPick）
			const pick = (r) => props.onPick({
				key: r.key, platform: plat === 'gzh' ? '公众号' : '小红书', title: r.title,
				hot: r.hot, url: r.url, date: r.date, summary: r.summary, account: r.account
			})

			const platTab = (key) => h('button', {
				key, type: 'button',
				style: Object.assign({}, pill, plat === key ? S.tabOn : S.tabOff),
				onClick: () => { setPlat(key); setDay(''); setCat('全部'); setQ(''); setNote('') }
			}, VIRAL_SRC[key].label)

			// 表格行：12 层嵌套的 h() 数不清括号，所以先拼成节点数组再组装。
			const rowNodes = pageRows.map((r) => h('tr', { key: r.key },
				h('td', { style: Object.assign({}, S.td, S.num) }, cfg.rank(r)),
				// 封面 + 标题 + 账号·分类，对应截图里的「文章 / 账号」列
				h('td', { style: S.td }, h('div', { style: { display: 'flex', gap: '9px', alignItems: 'flex-start' } },
					r.cover ? (r.url
						? h('a', {
							href: r.url, target: '_blank', rel: 'noreferrer noopener',
							title: '打开原文', style: { flex: '0 0 auto', display: 'block', lineHeight: 0 }
						}, h('img', {
							src: r.cover, alt: '', loading: 'lazy',
							style: {
								width: '54px', height: '38px', objectFit: 'cover',
								borderRadius: '5px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', cursor: 'pointer'
							},
							onError: (ev) => { ev.target.style.visibility = 'hidden' }
						}))
						: h('img', {
							src: r.cover, alt: '', loading: 'lazy',
							style: {
								width: '54px', height: '38px', flex: '0 0 auto', objectFit: 'cover',
								borderRadius: '5px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)'
							},
							onError: (ev) => { ev.target.style.visibility = 'hidden' }
						})) : null,
					h('div', { style: { minWidth: 0 } },
						// 标题就是原文入口：整行最显眼的位置，点标题直接跳原文。
						// 光靠右下角一个「↗」没人找得到（用户反馈过），所以标题、封面、
						// 账号名、以及操作列的按钮全部可点。
						r.url ? h('a', {
							href: r.url, target: '_blank', rel: 'noreferrer noopener',
							style: {
								fontWeight: 550, lineHeight: '1.5', color: 'inherit',
								textDecoration: 'none', display: 'block'
							},
							title: '打开原文：' + (r.title || ''),
							onMouseEnter: (ev) => { ev.currentTarget.style.textDecoration = 'underline' },
							onMouseLeave: (ev) => { ev.currentTarget.style.textDecoration = 'none' }
						}, r.title, h('span', {
							style: {
								marginLeft: '6px', fontSize: '11px', fontWeight: 400,
								color: 'var(--dsw-alias-label-secondary)'
							}
						}, '↗'))
							: h('div', { style: { fontWeight: 550, lineHeight: '1.5' } }, r.title),
						h('div', { style: { marginTop: '3px', fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)' } },
							r.accountUrl ? h('a', {
								href: r.accountUrl, target: '_blank', rel: 'noreferrer noopener',
								style: { color: 'inherit', textDecoration: 'none' }, title: '打开账号主页',
								onMouseEnter: (ev) => { ev.currentTarget.style.textDecoration = 'underline' },
								onMouseLeave: (ev) => { ev.currentTarget.style.textDecoration = 'none' }
							}, r.account || '—') : (r.account || '—'),
							' · ' + cfg.catOf(r).join('/'),
							r.original ? h('span', { style: { marginLeft: '6px' } }, '原创') : null),
						r.summary ? h('div', {
							style: {
								marginTop: '3px', fontSize: '11.5px', lineHeight: '1.5',
								color: 'var(--dsw-alias-label-secondary)',
								display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden'
							}
						}, r.summary) : null))),
				h('td', { style: S.td }, h('span', { style: { fontWeight: 600 } }, cfg.metric(r) || '—')),
				h('td', { style: Object.assign({}, S.td, S.mono) }, cfg.detail(r)),
				h('td', { style: Object.assign({}, S.td, S.mono) }, (r.publicTime || '—').slice(0, 16)),
				h('td', { style: S.td }, h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center' } },
					rowState[r.key] === 'analyzed'
						? h('button', { style: Object.assign({}, S.mini, S.miniOff), type: 'button', disabled: false, onClick: () => pick(r) }, '再生成')
						: h('button', {
							style: S.mini, type: 'button', disabled: !!pending[r.key],
							onClick: () => pick(r)
						}, pending[r.key] ? '生成中…'
							: rowState[r.key] === 'queued' ? '待生成 · 改参数' : '生成选题'),
					// 「记下灵感」（2026-11-21 加）：看到一条爆文有想法时，
					// 不用切到灵感笔记再回头找这条 —— 直接在这里记，
					// 弹窗会把这篇爆文作为「灵感来源」自动填好。
					props.onInspired
						? h('button', {
							style: S.mini, type: 'button',
							title: '记一条灵感，自动关联这篇爆文',
							onClick: () => props.onInspired(r, plat)
						}, '记下灵感')
						: null,
					r.url ? h('a', {
						href: r.url, target: '_blank', rel: 'noreferrer noopener',
						style: {
							fontSize: '12px', whiteSpace: 'nowrap', textDecoration: 'none',
							padding: '3px 8px', borderRadius: '7px',
							border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)',
							color: 'var(--dsw-alias-label-primary, inherit)'
						},
						title: '在新标签页打开原文',
						onMouseEnter: (ev) => { ev.currentTarget.style.background = 'var(--dsw-alias-bg-layer-2, rgba(0,0,0,.04))' },
						onMouseLeave: (ev) => { ev.currentTarget.style.background = 'transparent' }
					}, '打开原文') : null))))

			const tableNode = h('div', { style: S.wrap, ref: listTop },
				h('table', { style: S.table },
					h('thead', null, h('tr', null,
						h('th', { style: Object.assign({}, S.th, S.num) }, '名次'),
						h('th', { style: S.th }, '文章 / 账号'),
						h('th', { style: S.th }, cfg.metricLabel),
						h('th', { style: S.th }, cfg.detailLabel),
						h('th', { style: S.th }, '发布于'),
						h('th', { style: S.th }, '操作'))),
					h('tbody', null, rowNodes)))

			const pager = pageCount > 1 ? h('div', {
				style: {
					display: 'flex', gap: '8px', alignItems: 'center', justifyContent: 'center',
					padding: '10px 0 2px', fontSize: '12.5px', color: 'var(--dsw-alias-label-secondary)'
				}
			},
				h('button', {
					style: Object.assign({}, pill, page === 0 ? S.tabOff : S.tabOn, { cursor: page === 0 ? 'default' : 'pointer' }),
					type: 'button', disabled: page === 0, onClick: () => gotoPage(page - 1)
				}, '上一页'),
				h('span', null, '第 ' + (page + 1) + ' / ' + pageCount + ' 页 · 共 ' + filtered.length + ' 篇'),
				h('button', {
					style: Object.assign({}, pill, page >= pageCount - 1 ? S.tabOff : S.tabOn, { cursor: page >= pageCount - 1 ? 'default' : 'pointer' }),
					type: 'button', disabled: page >= pageCount - 1, onClick: () => gotoPage(page + 1)
				}, '下一页')) : null

			const toolbar = h('div', { style: Object.assign({}, S.stageHead, { marginTop: '2px' }) },
				h('input', {
					type: 'date', value: dayKey,
					min: dates[0] || undefined,
					max: dates[dates.length - 1] || undefined,
					style: sel,
					onChange: (ev) => { setDay(ev.target.value); setQ(''); setPage(0) }
				}),
				h('select', { style: sel, value: cat, onChange: (ev) => { setCat(ev.target.value); setPage(0) } },
					catOptions.map((c) => h('option', { key: c, value: c }, c === '全部' ? '全部分类' : c))),
				h('select', { style: sel, value: sortBy, onChange: (ev) => { setSortBy(ev.target.value); setPage(0) } },
					h('option', { value: 'hot' }, '按热度'),
					h('option', { value: 'time' }, '按发布时间')),
				h('input', {
					style: Object.assign({}, S.search, { marginTop: 0, maxWidth: '240px' }),
					placeholder: '搜索标题或账号…', value: q,
					onChange: (ev) => { setQ(ev.target.value); setPage(0) }
				}),
				h('span', { style: { fontSize: '12.5px', color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap' } },
					(loading ? '载入中… ' : '') + '筛选结果 ' + filtered.length + ' 篇' +
					(cat === '全部' ? '' : ' · ' + cat) +
					(counts[dayKey] ? '（该日共 ' + counts[dayKey] + ' 篇）' : '')))

			const listBody = !dates.length
				? h('div', { style: S.placeholder }, '还没有' + cfg.label + '数据。点上面的「采集爆文」抓昨天的榜单。')
				: h('div', null, toolbar,
					!filtered.length
						? h('div', { style: S.placeholder }, '没有匹配的爆文（该日期共 ' + rows.length + ' 篇）')
						: h('div', null, tableNode, pager))

			const headBar = h('div', { style: S.head },
				h('h1', { style: S.h1 }, '爆文库'),
				h('p', { style: S.sub }, cfg.note +
					(fetchedAt ? ' 最近采集：' + fetchedAt + '。' : '') +
					'　（今日头条暂未接入：它只提供关键词搜索、没有当日榜单接口。）'),
				h('div', { style: S.stageHead },
					platTab('gzh'),
					platTab('xhs'),
					h('button', {
						style: Object.assign({}, pill, S.tabOn, { cursor: busy ? 'default' : 'pointer' }),
						type: 'button', disabled: busy, onClick: doFetch
					}, busy ? cfg.slow : '采集爆文'),
					h('span', {
						style: { marginLeft: 'auto', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap' }
					}, cfg.source),
					note ? h('span', {
						style: {
							fontSize: '12px', whiteSpace: 'nowrap',
							color: note.indexOf('失败') >= 0 ? 'var(--dsw-alias-label-error, #c0392b)' : 'var(--dsw-alias-label-secondary)'
						}
					}, note) : null))

			return h('div', { style: { display: 'flex', flexDirection: 'column', minHeight: 0, flex: '1 1 auto' } },
				headBar,
				h('div', { style: S.body },
					props.error ? h('div', { style: S.err }, props.error) : null,
					listBody))
		}

		// ── 选题库：一个「选题方案」（不是一条标题） ──
		// 字段对应选题 skill 的实际产出：
		//   aws-wechat-article-topics → 角度 / 标题候选 / 大纲 / 摘要 / 工作量 / 需额外素材
		//   bigpeng-hot-gzh           → 方向 / 公式化标题 / 为何可能点 / 兑现 / 首选
		function parseJson(s, fallback) {
			try {
				const v = JSON.parse(s || '')
				return Array.isArray(v) ? v : fallback
			} catch (err) { return fallback }
		}

		// 选题大纲 → 创作台「文章骨架」文本。与 Python 端 topic_fields.outline_to_skeleton
		// 同一套格式：「第 N 节｜标题｜约 X 字｜gist」，多节换行。
		// 目的是让创作台骨架框直接带出选题阶段定好的大纲，创作者可改。
		function outlineToSkeleton(outlineJson) {
			const nodes = parseJson(outlineJson, [])
			if (!nodes || !nodes.length) return ''
			const lines = []
			for (let i = 0; i < nodes.length; i++) {
				const n = nodes[i]
				if (typeof n === 'string') { lines.push(n); continue }
				const heading = (n && n.heading || '').trim()
				const words = n && n.words
				const gist = (n && n.gist || '').trim()
				let part = '第 ' + (i + 1) + ' 节'
				if (heading) part += '｜' + heading
				if (words) part += '｜约 ' + words + ' 字'
				if (gist) part += '｜' + gist
				lines.push(part)
			}
			return lines.join('\n')
		}

		// ── 首页（2026-11-26）────────────────────────────────────────
		//
		// 一屏回答「今天干什么」。数据全部来自 /api/workbench/home（tools/home-data.py）。
		//
		// 布局原则（用户明确说过，第一版做错了）：
		//   **卡片只是「区域」的容器，不是内容形态。**
		//   区域里该横排指标就横排（今日战报），该是列表就是列表（素材推荐/选题早报），
		//   该按账号分块就分块（今日待办）。不要把所有东西都塞成一样的小卡片。
		//
		// 所以这里是「几个全宽区域竖着叠」，每个区域内部各自排：
		//   ① 今日战报   一条横排指标带
		//   ② 创作素材推荐 左右两列：热点 10 / 资讯 10
		//   ③ 选题早报   左右两列共 10 条
		//   ④ 今日待办   按账号分块（整宽自动折行）
		//   ⑤ 其它统计   四格
		//
		// 另一条约束（第一版踩过）：根节点必须自己带 overflow:auto。
		// 外层 S.page 是 height:100% 的 flex 列，子组件不自己滚，超出一屏就看不见。
		function Dashboard(props) {
			const [data, setData] = React.useState(null)
			const [err, setErr] = React.useState('')
			const [busy, setBusy] = React.useState(false)

			const load = React.useCallback(async () => {
				setBusy(true)
				setErr('')
				try {
					const r = await apiGet('/api/workbench/home')
					if (!r || r.ok === false) throw new Error((r && r.error) || '读取失败')
					setData(r)
				} catch (e) {
					setErr(String((e && e.message) || e))
				} finally {
					setBusy(false)
				}
			}, [])

			React.useEffect(() => { load() }, [load])

			const mut = 'var(--dsw-alias-label-primary)'
			const dim = 'var(--dsw-alias-label-secondary)'
			const line = 'color-mix(in srgb, ' + mut + ' 12%, transparent)'
			const soft = 'color-mix(in srgb, ' + mut + ' 3.5%, transparent)'
			const accent = '#2f7df6'
			const ok = '#18794e'
			const warn = '#b54708'

			const D = {
				page: {
					flex: '1 1 auto', minHeight: 0, overflow: 'auto',
					padding: '18px 24px 48px', boxSizing: 'border-box',
					display: 'flex', flexDirection: 'column', gap: '14px'
				},
				head: { display: 'flex', alignItems: 'baseline', gap: '11px', flexWrap: 'wrap', marginBottom: '2px' },
				h1: { fontSize: '20px', fontWeight: 700, margin: 0, lineHeight: 1.2, letterSpacing: '-0.2px' },
				sub: { fontSize: '12px', color: dim },
				// 区域：全宽的一条，内部自己排
				region: {
					border: '1px solid ' + line, borderRadius: '14px', background: soft,
					padding: '15px 18px 16px', minWidth: 0,
					boxShadow: '0 1px 3px color-mix(in srgb, ' + mut + ' 5%, transparent)'
				},
				regionHead: {
					display: 'flex', alignItems: 'baseline', gap: '10px', flexWrap: 'wrap',
					paddingBottom: '11px', marginBottom: '12px', borderBottom: '1px solid ' + line
				},
				regionTitle: { fontSize: '14px', fontWeight: 700, letterSpacing: '0.1px' },
				regionHint: { fontSize: '11.5px', color: dim },
				regionRight: { marginLeft: 'auto', fontSize: '11.5px', color: dim },
				// ① 战报：4 列网格，稳定 4+4 两排
				//
				// 固定 4 列而不是 auto-fill：auto-fill 在宽屏会排成 7 或 8 列，
				// 8 个指标就变成「一行放 6 个、剩 2 个掉下去」，右边空一大片。
				// 4 列在任何宽度下都是整齐的两排。
				// 窄屏（<720px）退成 2 列，靠下面 media 不行（内联样式），
				// 所以用 repeat(4, minmax(0,1fr)) + 每格自适应内边距，够窄时自然挤压。
				metricGrid: {
					display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
					gap: '14px 0', alignItems: 'start'
				},
				metricCell: { padding: '2px 18px', borderLeft: '1px solid ' + line, minWidth: 0 },
				metricN: { fontSize: '28px', fontWeight: 700, lineHeight: 1.05, fontVariantNumeric: 'tabular-nums', letterSpacing: '-0.5px' },
				metricK: { fontSize: '11.5px', color: dim, marginTop: '4px', fontWeight: 600 },
				metricX: { fontSize: '10.5px', color: dim, marginTop: '2px' },
				// 可点的指标：鼠标手型 + hover 时底色浮起一点（否则看不出能点）
				metricBtn: { cursor: 'pointer', borderRadius: '7px', transition: 'background .12s' },
				// 页头按钮（刷新）：**不能复用 D.btnMain** ——
				// 那个是列表行里的按钮，带 width:100% 用来撑满固定列宽，
				// 放在页头这种内容宽度自适应的容器里会被挤成一条。
				headBtn: {
					border: '1px solid ' + accent, background: accent, color: '#fff',
					borderRadius: '7px', padding: '5px 15px', font: 'inherit',
					fontSize: '12px', fontWeight: 700, cursor: 'pointer',
					whiteSpace: 'nowrap', lineHeight: 1.4
				},
				headBtnOff: {
					border: '1px solid ' + line, background: 'transparent', color: dim,
					borderRadius: '7px', padding: '5px 15px', font: 'inherit',
					fontSize: '12px', fontWeight: 700, cursor: 'default',
					whiteSpace: 'nowrap', lineHeight: 1.4
				},
				// ②③ 两列（右列带竖分隔，两列内容不再糊在一起）
				twoCol: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0', alignItems: 'start' },
				colBox: { minWidth: 0, padding: '0 18px 0 0' },
				colBoxRight: { minWidth: 0, padding: '0 0 0 18px', borderLeft: '1px solid ' + line },
				colHead: { display: 'flex', alignItems: 'baseline', gap: '8px', marginBottom: '7px' },
				colTitle: { fontSize: '12.5px', fontWeight: 700 },
				colNote: { fontSize: '10.5px', color: dim },
				// ── 列表行：固定列宽的网格 ──
				//
				// 为什么不用 flex：flex 下按钮/标签的宽度随文字变，
				// 每行右边缘都不同，看起来参差不齐（第一版就是这个毛病）。
				// 改成固定列宽后，编号、标题、按钮、标签各自成一列，右边缘齐平。
				matRow: {
					display: 'grid', gridTemplateColumns: '18px minmax(0, 1fr) 74px',
					alignItems: 'center', columnGap: '10px',
					padding: '7px 2px', borderTop: '1px dashed ' + line, minWidth: 0
				},
				topicRow: {
					display: 'grid', gridTemplateColumns: '18px minmax(0, 1fr) 50px 70px',
					alignItems: 'center', columnGap: '10px',
					padding: '8px 2px', borderTop: '1px dashed ' + line, minWidth: 0
				},
				// 标题行：角标 + 标题（角标在左上，标题截断不受影响）
				titleLine: { display: 'flex', alignItems: 'center', gap: '5px', minWidth: 0 },
				// 「已出」角标：斜切一角的小标记，像盖章一样压在标题前
				cornerMark: {
					flex: '0 0 auto', fontSize: '9px', fontWeight: 800, lineHeight: '13px',
					padding: '0 4px', color: '#fff', background: ok,
					borderRadius: '2px', letterSpacing: '0.3px',
					transform: 'skewX(-8deg)', cursor: 'help'
				},
				idx: {
					fontSize: '10.5px', color: dim, fontWeight: 700,
					textAlign: 'right', fontVariantNumeric: 'tabular-nums'
				},
				rowBody: { minWidth: 0 },
				rowTitle: {
					fontSize: '12.5px', lineHeight: 1.5, overflow: 'hidden',
					textOverflow: 'ellipsis', whiteSpace: 'nowrap', display: 'block'
				},
				rowMeta: {
					fontSize: '10.5px', color: dim, marginTop: '2px',
					overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap'
				},
				tagBox: { display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '4px', flexWrap: 'wrap', minWidth: 0 },
				tag: {
					flex: '0 0 auto', fontSize: '9.5px', fontWeight: 700, padding: '0 6px',
					borderRadius: '4px', border: '1px solid ' + line, color: dim, lineHeight: '16px',
					whiteSpace: 'nowrap', maxWidth: '92px', overflow: 'hidden', textOverflow: 'ellipsis'
				},
				tagOn: {
					flex: '0 0 auto', fontSize: '9.5px', fontWeight: 700, padding: '0 6px',
					borderRadius: '4px', lineHeight: '16px', color: accent,
					border: '1px solid color-mix(in srgb, ' + accent + ' 35%, transparent)',
					background: 'color-mix(in srgb, ' + accent + ' 8%, transparent)',
					whiteSpace: 'nowrap', maxWidth: '92px', overflow: 'hidden', textOverflow: 'ellipsis'
				},
				tagOk: {
					flex: '0 0 auto', fontSize: '9.5px', fontWeight: 700, padding: '0 6px',
					borderRadius: '4px', lineHeight: '16px', color: ok,
					border: '1px solid color-mix(in srgb, ' + ok + ' 35%, transparent)',
					background: 'color-mix(in srgb, ' + ok + ' 8%, transparent)', whiteSpace: 'nowrap'
				},
				score: { fontSize: '11.5px', fontWeight: 700, color: accent, textAlign: 'right', fontVariantNumeric: 'tabular-nums' },
				btn: {
					width: '100%', boxSizing: 'border-box', border: '1px solid ' + line,
					background: 'transparent', color: mut, borderRadius: '6px',
					padding: '3px 0', font: 'inherit', fontSize: '10.5px', fontWeight: 600,
					cursor: 'pointer', whiteSpace: 'nowrap', textAlign: 'center'
				},
				btnMain: {
					width: '100%', boxSizing: 'border-box', border: '1px solid ' + accent,
					background: accent, color: '#fff', borderRadius: '6px',
					padding: '3px 0', font: 'inherit', fontSize: '10.5px', fontWeight: 700,
					cursor: 'pointer', whiteSpace: 'nowrap', textAlign: 'center'
				},
				// ⑤ 对标监测：一账号一卡
				benchGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: '11px' },
				benchCard: {
					border: '1px solid ' + line, borderRadius: '10px', padding: '11px 13px',
					display: 'flex', flexDirection: 'column', gap: '7px',
					minWidth: 0, background: 'color-mix(in srgb, ' + mut + ' 1.5%, transparent)'
				},
				benchTop: { display: 'flex', alignItems: 'center', gap: '7px', minWidth: 0 },
				benchKv: { display: 'flex', gap: '10px', flexWrap: 'wrap', fontSize: '10.5px', color: dim },
				benchArt: {
					display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0,
					padding: '4px 0', borderTop: '1px dashed ' + line
				},
				benchArtTitle: {
					flex: '1 1 auto', minWidth: 0, fontSize: '11.5px', lineHeight: 1.45,
					color: 'inherit', textDecoration: 'none', cursor: 'pointer',
					overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', display: 'block'
				},
				tagNew: {
					flex: '0 0 auto', fontSize: '9px', fontWeight: 800, padding: '0 4px',
					borderRadius: '3px', lineHeight: '14px', color: '#fff', background: accent
				},
				tagOff: {
					flex: '0 0 auto', fontSize: '9px', padding: '0 4px', borderRadius: '3px',
					lineHeight: '14px', color: dim, border: '1px solid ' + line, whiteSpace: 'nowrap'
				},
				benchRemix: {
					flex: '0 0 auto', border: '1px solid color-mix(in srgb, ' + accent + ' 45%, transparent)',
					background: 'color-mix(in srgb, ' + accent + ' 8%, transparent)',
					color: accent, borderRadius: '4px', padding: '0 6px', font: 'inherit',
					fontSize: '9.5px', fontWeight: 700, cursor: 'pointer',
					whiteSpace: 'nowrap', lineHeight: '16px'
				},
				// 【去创作】：比【二创】更实心，因为它是更直接的主路径
				benchWrite: {
					flex: '0 0 auto', border: '1px solid ' + accent, background: accent,
					color: '#fff', borderRadius: '4px', padding: '0 6px', font: 'inherit',
					fontSize: '9.5px', fontWeight: 700, cursor: 'pointer',
					whiteSpace: 'nowrap', lineHeight: '16px'
				},
				// ④ 待办：按账号分块
				todoGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))', gap: '12px' },
				todo: {
					border: '1px solid ' + line, borderRadius: '10px', padding: '12px 14px',
					display: 'flex', flexDirection: 'column', gap: '9px', minWidth: 0,
					background: 'color-mix(in srgb, ' + mut + ' 1.5%, transparent)'
				},
				// 有欠账 = 橙色左边框 + 淡橙底；达标 = 绿色。扫一眼就知道哪个号没搞定
				todoWarn: {
					borderColor: 'color-mix(in srgb, ' + warn + ' 32%, transparent)',
					borderLeft: '3px solid ' + warn,
					background: 'color-mix(in srgb, ' + warn + ' 4%, transparent)'
				},
				todoOk: {
					borderColor: 'color-mix(in srgb, ' + ok + ' 32%, transparent)',
					borderLeft: '3px solid ' + ok
				},
				todoTop: { display: 'flex', alignItems: 'center', gap: '7px', minWidth: 0 },
				todoName: { fontSize: '13px', fontWeight: 700 },
				// 单条待办
				todoItem: {
					display: 'flex', alignItems: 'center', gap: '7px',
					padding: '6px 0', borderTop: '1px dashed ' + line, minWidth: 0
				},
				todoItemDone: { opacity: .62 },
				todoTick: { flex: '0 0 auto', fontSize: '10.5px', color: warn, fontWeight: 700 },
				todoTickOn: { flex: '0 0 auto', fontSize: '10.5px', color: ok, fontWeight: 700 },
				todoText: { fontSize: '11.5px', lineHeight: 1.45, color: mut, fontWeight: 600 },
				todoWhy: { fontSize: '10px', color: dim, marginTop: '1px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
				todoGo: {
					flex: '0 0 auto', border: '1px solid ' + accent, background: 'transparent',
					color: accent, borderRadius: '5px', padding: '2px 8px', font: 'inherit',
					fontSize: '10.5px', fontWeight: 700, cursor: 'pointer', whiteSpace: 'nowrap'
				},
				todoFoot: {
					display: 'flex', gap: '10px', flexWrap: 'wrap',
					fontSize: '10.5px', color: dim, paddingTop: '7px', borderTop: '1px solid ' + line
				},
				goalBar: { height: '5px', borderRadius: '3px', background: 'color-mix(in srgb, ' + mut + ' 9%, transparent)', overflow: 'hidden' },
				goalFill: { height: '100%', borderRadius: '3px', background: ok },
				kv: { display: 'flex', gap: '12px', flexWrap: 'wrap', fontSize: '10.5px', color: dim },
				// ⑤ 统计四格
				four: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: '12px 22px' },
				chart: { display: 'flex', alignItems: 'flex-end', gap: '7px', height: '66px' },
				col: { flex: '1 1 0', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'flex-end', gap: '2px', height: '100%', minWidth: 0 },
				bars: { display: 'flex', alignItems: 'flex-end', gap: '2px', height: '100%' },
				barD: { width: '8px', borderRadius: '2px 2px 0 0', background: accent },
				barP: { width: '8px', borderRadius: '2px 2px 0 0', background: 'color-mix(in srgb, ' + accent + ' 30%, transparent)' },
				colX: { fontSize: '9px', color: dim, whiteSpace: 'nowrap' },
				barRow: { display: 'flex', alignItems: 'center', gap: '7px', padding: '2px 0' },
				barLabel: { flex: '0 0 72px', fontSize: '10.5px', color: dim, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
				barTrack: { flex: '1 1 auto', height: '6px', borderRadius: '3px', background: 'color-mix(in srgb, ' + mut + ' 8%, transparent)', overflow: 'hidden', minWidth: 0 },
				barFill: { height: '100%', borderRadius: '3px', background: accent },
				barNum: { flex: '0 0 26px', textAlign: 'right', fontSize: '10.5px', fontWeight: 700, fontVariantNumeric: 'tabular-nums' },
				empty: { fontSize: '11.5px', color: dim, padding: '6px 0', lineHeight: 1.7 },
				legend: { display: 'flex', gap: '12px', fontSize: '10px', color: dim, marginTop: '5px' },
				dot: { display: 'inline-block', width: '7px', height: '7px', borderRadius: '2px', marginRight: '4px', verticalAlign: 'middle' },

				// ── 新版首页样式（2026-12-10）──────────────────────────
				//
				// 三个区块取代原来的 7 个：
				//   ① metricBar  今日进度（一条横条，原来 4 格 + 另 4 格）
				//   ② todo*      今天要做的事（提到第二位，首页唯一要交互的地方）
				//   ③ fold*      其余全部折叠（<details>，默认收起）
				// 0 值压淡：既显示「今天还没发」又不抢眼

				// ── 今日进度横条 ──
				//
				// 5 格并排、之间 1px 缝。用 gap:1px + 外层底色画分隔线，
				// 比给每格加 border-right 好：不用处理「最后一格右边多一条线」。
				metricBar: {
					display: 'flex', alignItems: 'stretch', gap: '1px',
					background: line, borderRadius: '12px', overflow: 'hidden'
				},
				metricBarCell: {
					flex: '1 1 0', minWidth: 0, padding: '12px 14px',
					background: 'var(--dsw-alias-bg-layer-1)', cursor: 'pointer',
					transition: 'background .15s'
				},
				metricBarNum: { fontSize: '21px', fontWeight: 800, letterSpacing: '-0.4px', lineHeight: 1.2, color: mut },
				// 0 值压淡：既显示「今天还没发」，又不跟真数字抢注意力
				metricBarZero: { color: 'color-mix(in srgb, ' + mut + ' 30%, transparent)' },
				metricBarLabel: { fontSize: '11.5px', color: mut, marginTop: '2px' },
				metricBarHint: {
					fontSize: '10.5px', color: dim, marginTop: '1px',
					overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap'
				},

				todoGrid: {
					display: 'grid', gap: '12px',
					gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))', alignItems: 'stretch'
				},
				todoCard: {
					border: '1px solid ' + line, borderRadius: '12px', padding: '12px 14px 11px',
					background: 'var(--dsw-alias-bg-layer-1)',
					display: 'flex', flexDirection: 'column', gap: '8px'
				},
				todoWho: { display: 'flex', alignItems: 'center', gap: '7px' },
				todoDot: { width: '7px', height: '7px', borderRadius: '50%', background: ok, flex: '0 0 auto' },
				todoName: { fontSize: '13px', fontWeight: 700, color: mut },
				todoTracks: { fontSize: '10.5px', color: dim, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
				todoIdle: { padding: '12px', borderRadius: '8px', background: soft, fontSize: '12px', color: dim, textAlign: 'center' },
				todoItem: {
					display: 'flex', alignItems: 'center', gap: '7px',
					padding: '7px 9px', borderRadius: '8px', background: soft, cursor: 'pointer',
					transition: 'background .15s'
				},
				todoBadge: {
					fontSize: '10px', padding: '1px 6px', borderRadius: '4px', flex: '0 0 auto',
					background: line, color: mut
				},
				todoTitle: { flex: '1 1 auto', fontSize: '12.5px', color: mut, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
				todoGo: { flex: '0 0 auto', fontSize: '11px', fontWeight: 600, color: accent },

				// 折叠区：<details> 自带展开状态，重渲染不会被重置
				fold: {
					borderTop: '1px solid ' + line, paddingTop: '2px'
				},
				foldHead: {
					display: 'flex', alignItems: 'baseline', gap: '9px', cursor: 'pointer',
					padding: '8px 0', fontSize: '12.5px', color: dim, listStyle: 'none'
				},
				foldTitle: { fontSize: '12.5px', fontWeight: 650, color: mut },
				foldHint: { fontSize: '11px', color: dim },
				foldBody: { paddingBottom: '6px' },

				runList: { display: 'flex', flexDirection: 'column', gap: '6px' },
				runRow: {
					display: 'flex', alignItems: 'center', gap: '9px',
					padding: '7px 11px', borderRadius: '8px',
					border: '1px solid ' + line, fontSize: '12px', background: 'var(--dsw-alias-bg-layer-1)'
				},
				runName: { fontWeight: 600, color: mut, flex: '0 0 auto', width: '70px' },
				runSummary: { flex: '1 1 auto', color: dim, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
				runTime: { flex: '0 0 auto', fontSize: '11px', color: dim },

				// 素材横滚：一屏看四条，需要往右拖
				scroller: {
					display: 'flex', gap: '10px', overflowX: 'auto',
					paddingBottom: '8px', scrollbarWidth: 'thin'
				},
				recCard: {
					flex: '0 0 236px', border: '1px solid ' + line, borderRadius: '10px',
					padding: '10px 12px', background: 'var(--dsw-alias-bg-layer-1)',
					display: 'flex', flexDirection: 'column', gap: '5px'
				},
				recSrc: { fontSize: '10px', color: dim },
				recTitle: {
					fontSize: '12.5px', fontWeight: 600, color: mut, lineHeight: 1.45,
					display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical',
					overflow: 'hidden', minHeight: '36px'
				},
				recAct: { fontSize: '11px', fontWeight: 600, color: accent, cursor: 'pointer', marginTop: 'auto' },

				// 紧凑表格：选题早报 / 对标监测
				miniTable: {
					border: '1px solid ' + line, borderRadius: '10px',
					overflow: 'hidden', background: 'var(--dsw-alias-bg-layer-1)'
				},
				mtable: { width: '100%', borderCollapse: 'collapse', fontSize: '12px' },
				mth: {
					textAlign: 'left', padding: '7px 12px', fontSize: '11px',
					color: dim, fontWeight: 600, background: soft,
					borderBottom: '1px solid ' + line
				},
				mthN: { textAlign: 'left', padding: '7px 12px', fontSize: '11px', color: dim, fontWeight: 600, background: soft, borderBottom: '1px solid ' + line, width: '90px' },
				mthT: { textAlign: 'left', padding: '7px 12px', fontSize: '11px', color: dim, fontWeight: 600, background: soft, borderBottom: '1px solid ' + line, width: '74px' },
				mtd: { padding: '7px 12px', color: mut, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '0' },
				mtdDim: { padding: '7px 12px', color: dim, whiteSpace: 'nowrap' },
				mtdAct: { color: accent, fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap' },
				// 停更标记：这个号已经很久没发，二创前要掂量
				benchStale: {
					marginLeft: '5px', fontSize: '9.5px', padding: '0 4px',
					borderRadius: '3px', background: 'color-mix(in srgb, ' + warn + ' 14%, transparent)',
					color: warn
				}
			}

			const STATUS_LABEL = {
				queued: '待写', draft: '初稿', polished: '已打磨', reviewed: '已审',
				formatted: '已排版', illustrated: '已配图', draftbox: '已入草稿箱'
			}

			const topics = props.topics || []
			const drafts = props.drafts || []
			const findTopic = (id) => topics.find((t) => t.id === id) || null
			const findDraft = (id) => drafts.find((d) => d.id === id) || null

			// 区域外壳。参数不叫 right / badge 这类词：client.js 别处有同名声明，
			// check-tdz.py 会误报成「先用后声明」（该类误报已累计 16 个，不再添新的）。
			const region = (key, title, hintTxt, rightTxt, body) =>
				h('div', { key, style: D.region },
					h('div', { style: D.regionHead },
						h('span', { style: D.regionTitle }, title),
						hintTxt ? h('span', { style: D.regionHint }, hintTxt) : null,
						rightTxt ? h('span', { style: D.regionRight }, rightTxt) : null),
					body)

			const goDraft = (id) => {
				const row = findDraft(id)
				if (row && props.onOpenDraft) props.onOpenDraft(row)
				else if (props.setMod) props.setMod('我的创作')
			}

			// 头部副标题兼作「今日概况」（2026-12-10 改）。
			//
			// 版本戳（2026-12-11 加）。
			//
			// 为什么加：首页改版后用户一直看不到指标条，而代码、生成产物、
			// 渲染输出三处都验证过是有的 —— 只剩「浏览器跑的是旧版」这一种可能。
			// 带上版本号，一眼就能确认加载的是哪一版，不用再靠猜。
			// **改首页结构时请同步这里的数字。**
			const HOME_BUILD = 'b12'
			const head = h('div', { style: D.head },
				h('h1', { style: D.h1 }, '首页'),
				h('span', {
					style: {
						fontSize: '10px', padding: '1px 6px', borderRadius: '4px',
						background: 'color-mix(in srgb, ' + mut + ' 8%, transparent)',
						color: dim, fontFamily: 'ui-monospace, Menlo, monospace'
					},
					title: '首页构建号。若与代码里的不一致，说明浏览器还在用旧版'
				}, HOME_BUILD),
				h('div', { style: D.sub },
					data ? ('今天 ' + data.today + '　·　订阅赛道：' + ((data.subscribedTracks || []).join('、') || '未设置'))
						: '读取中…'),
				h('div', { style: { marginLeft: 'auto' } },
					h('button', {
						type: 'button', style: busy ? D.headBtnOff : D.headBtn,
						disabled: busy, onClick: load
					}, busy ? '刷新中…' : '刷新')))

			if (err) {
				return h('div', { style: D.page }, head,
					h('div', { style: D.region },
						h('div', { style: { fontSize: '12.5px', color: warn } }, '读不到首页数据：' + err),
						h('div', { style: D.empty }, '点右上角「刷新」再试；仍失败就看设置里的数据库路径。')))
			}
			if (!data) {
				return h('div', { style: D.page }, head, h('div', { style: D.empty }, '正在汇总今天的进度…'))
			}

			const b = data.briefing || {}
			const hotRecs = (data.materialRecs || {}).hot || []
			const newsRecs = (data.materialRecs || {}).news || []
			const topicRecs = data.topicRecs || []
			const todos = data.todos || []
			const stats = data.stats || {}
			const tr = stats.trend || { days: [], drafts: [], publishes: [] }
			const funnel = stats.funnel || {}
			const tstats = stats.trackStats || []
			const lib = stats.library || {}

						// ── 首页改版（2026-12-10）────────────────────────────────────
			//
			// 改版前的问题（用户反馈「不清晰、展示有点多」）：
			//   · 7 个区块一次铺开，805 行渲染代码
			//   · 素材推荐堆 20 条、选题 10 条、对标 5 张卡，一屏塞不下
			//   · **三块内容都在讲数字**（今日战报 4 格 / 今日执行 4 张 / 其它统计 4 格）
			//   · 真正该做的事（待办）排在第五位，得滚两屏才看到
			//   · 打开首页看到一堆信息，但不知道下一步点哪儿
			//
			// 改版原则：**首页只回答「今天我要做什么」。**
			//   ① 指标合成一条横条（原来三块数字并成一处）
			//   ② 待办提上来，紧跟指标条 —— 这是首页唯一需要交互的地方
			//   ③ 其余全部折叠，想看才展开
			//
			// 保留不变的：所有取数逻辑、事件回调、点击跳转。
			// 换掉的只有**排布**，不是功能。不想因为改个布局把能用的事件弄丢。

			const regions = []

			// ── ① 今日进度：一条横条（2026-12-10 加回）──
			//
			// 这栏之前删过一次（用户说「没有这栏信息」，我误以为指它），
			// 实际用户要的正是它 —— 首页第一眼要能看到今天的量。
			//
			// 只留 5 个真正跟「今天」有关的数。
			// 「热点榜 268 / 资讯池 346 / 已出图 66 / 图片素材 473」是**存量**不是今日进度，
			// 放这里只会稀释重点；它们在各模块自己的页面里都能看到。
			const metrics = [
				{ k: '今日采集素材', v: b.materials, x: '热点榜', go: '每日热榜' },
				{ k: '今日生成选题', v: b.topics, x: '候选 ' + (b.candidatePool || 0), go: '选题库' },
				{ k: '今日成稿', v: b.drafts, x: '最新创作', go: '我的创作' },
				{ k: '今日发布', v: b.published, x: '目标每号 1 篇', go: '发布管理', zero: (b.published || 0) === 0 },
				{ k: '草稿箱里', v: b.pendingPublish, x: '待发', go: '发布管理' },
			]
			regions.push(h('div', { style: D.metricBar },
				metrics.map((m) => h('div', {
					key: 'mp' + m.k, role: 'button',
					title: '点这里去「' + m.go + '」',
					style: D.metricBarCell,
					onClick: () => { if (props.setMod) props.setMod(m.go) }
				},
					h('div', { style: m.zero ? Object.assign({}, D.metricBarNum, D.metricBarZero) : D.metricBarNum },
						String(m.v == null ? 0 : m.v)),
					h('div', { style: D.metricBarLabel }, m.k),
					h('div', { style: D.metricBarHint }, m.x)))))

			// ── ② 今天要做的事：首页的主角 ──
			//
			// 这是改版的核心：把「该干什么」从第五位提到第二位。
			//
			// 每条待办直接给出**下一步动作**（入箱 / 配图 / 继续写），
			// 而不是让人点进去再想该干嘛。动作名跟「我的创作」里的按钮口径一致。
			//
			// 没有待办时不留空白 —— 给一个出口（去选题库），
			// 否则首页看起来像坏了。
			const todoBlocks = todos.map((t) => {
				const pending = t.pending || []
				return h('div', { key: 'tb' + t.slot, style: D.todoCard },
					h('div', { style: D.todoWho },
						h('span', { style: D.todoDot }),
						h('span', { style: D.todoName }, t.name || ('账号 ' + t.slot)),
						h('span', { style: D.todoTracks }, (t.tracks || []).slice(0, 3).join(' · '))),
					pending.length === 0
						? h('div', { style: D.todoIdle }, '这个号没有待处理的稿子')
						: pending.map((p) => {
							// 下一步动作按状态给：已配图→入箱，其余→推进阶段
							const st = String(p.status || p.draft_status || '')
							const next = st === 'illustrated' ? '入箱'
								: st === 'formatted' ? '配图'
									: st === 'draft' || st === 'polished' ? '继续写' : '处理'
							return h('div', {
								key: 'ti' + (p.id != null ? p.id : p.draft_id),
								style: D.todoItem,
								role: 'button',
								title: '打开「' + (p.title || '这篇') + '」',
								onClick: () => goDraft(p.id != null ? p.id : p.draft_id)
							},
								h('span', { style: D.todoBadge }, STATUS_LABEL[st] || (st || '待写')),
								h('span', { style: D.todoTitle }, p.title || ('草稿 #' + (p.id != null ? p.id : p.draft_id))),
								h('span', { style: D.todoGo }, next + ' →'))
						}))
			})
			regions.push(h('div', { style: D.region },
				h('div', { style: D.regionHead },
					h('span', { style: D.regionTitle }, '今天要做的事'),
					h('span', { style: D.regionHint }, todos.length
						? (todos.length + ' 个账号 · ' + todos.reduce((n, t) => n + ((t.pending || []).length), 0) + ' 篇待处理')
						: ''),
					h('span', {
						style: Object.assign({}, D.regionRight, { cursor: 'pointer' }),
						role: 'button',
						onClick: () => { if (props.setMod) props.setMod('选题库') }
					}, '去选题库 →')),
				todoBlocks.length === 0
					? h('div', { style: D.todoIdle, css: 'wide' }, '还没有配置公众号。到「设置」里加一个号，才谈得上排期。')
					: h('div', { style: D.todoGrid }, todoBlocks)))

			// ── ③ 折叠区：其余内容 ──
			//
			// 默认全收起。理由：指标条已经用「3 篇成稿」体现了执行结果，
		// 想看细节才展开。首页第一屏留给「今天做什么」。
			//
			// 用 <details> 而不是自己维护展开状态：
			// 组件重渲染（比如点刷新）时 <details> 的展开状态在 DOM 上，不会被重置；
			// 而 useState 方案会跟着重渲染回到默认值，表现为「刚展开的一刷新又收起来了」。
			// 默认展开（2026-12-10 用户要求）：
			// 上一版默认收起，结果打开首页只能看到待办，
			// 用户还得挨个点开才知道有料。现在全部摊开，想收起再点。
			const fold = (key, title, hintTxt, body) =>
				h('details', { key, style: D.fold, open: true },
					h('summary', { style: D.foldHead },
						h('span', { style: D.foldTitle }, title),
						hintTxt ? h('span', { style: D.foldHint }, hintTxt) : null),
					h('div', { style: D.foldBody }, body))

			// ③-1 今日执行：一行一个，不再占四张大卡
			regions.push(fold('runs', '今日执行', '07:00 采集 · 07:15 自动创作 · 07:20 资讯雷达',
				h('div', { style: D.runList },
					(data.runs || []).length === 0
						? h('div', { style: D.empty }, '今天还没有执行记录。')
						: (data.runs || []).map((r) => {
							// 三态记号：✓ 跑完 / ✕ 失败 / · 还没跑
							// 颜色用 outer 作用域的 ok / warn / dim（Dashboard 开头已定义）
							const isDone = r.status === 'done'
							const isBad = r.status === 'failed'
							return h('div', { key: 'run' + r.task, style: D.runRow },
								h('span', { style: { color: isBad ? warn : (isDone ? ok : dim), fontWeight: 700, flex: '0 0 auto' } },
									isBad ? '✕' : (isDone ? '✓' : '·')),
								h('span', { style: D.runName }, r.label || r.task),
								h('span', { style: D.runSummary }, (r.summary || r.error || '今天还没执行').slice(0, 60)),
								r.at ? h('span', { style: D.runTime }, r.at) : null)
						}))))

			// ③-2 创作素材推荐：横滚，不再竖排 20 条
			//
			// 20 条竖排要占三屏。横滚一屏看四条，需要就往右拖 ——
			// 素材是「刷」的东西，不是「读」的东西。
			const recCards = (list, kind) => list.map((x) => h('div', {
				key: kind + (x.key || x.title), style: D.recCard
			},
				h('div', { style: D.recSrc }, x.source || x.platform || kind),
				h('div', { style: D.recTitle, title: x.title }, x.title || ''),
				h('div', {
					style: D.recAct, role: 'button',
					onClick: () => { if (props.onPick) props.onPick(x) }
				}, '生成选题 →')))
			regions.push(fold('matrec', '创作素材推荐',
				'热点 ' + hotRecs.length + ' · 资讯 ' + newsRecs.length,
				h('div', { style: D.scroller },
					hotRecs.length === 0 && newsRecs.length === 0
						? h('div', { style: D.empty }, '今天还没有采到素材。去「每日热榜」抓一次。')
						: [recCards(hotRecs, 'hot'), recCards(newsRecs, 'news')])))

			// ③-3 选题早报：紧凑表格
			regions.push(fold('topics', '选题早报', topicRecs.length + ' 条候选',
				topicRecs.length === 0
					? h('div', { style: D.empty }, '还没有候选选题。点上面「去选题库」生成一批。')
					: h('div', { style: D.miniTable },
						h('table', { style: D.mtable },
							h('thead', null,
								h('tr', null,
									h('th', { style: D.mth }, '选题'),
									h('th', { style: D.mthN }, '赛道'),
									h('th', { style: D.mthT }, '分'),
									h('th', { style: D.mthT }, ''))),
							h('tbody', null,
								topicRecs.map((t) => h('tr', { key: 'tr' + t.id },
									h('td', { style: D.mtd }, h('span', { title: t.title }, t.title || '')),
									h('td', { style: D.mtdDim }, t.track || '—'),
									h('td', { style: D.mtdDim }, String(t.score == null ? '—' : t.score)),
									h('td', { style: D.mtd },
										h('span', {
											style: D.mtdAct, role: 'button',
											onClick: () => { if (props.onStart) props.onStart(t) }
										}, '去创作 →')))))
						))))  // end table / miniTable / fold / push

			// ③-4 对标监测：最新文章（2026-12-10 改）
			//
			// 原来这张表两列全是 `—`：`articles7d` / `avgRead` 这两个字段
			// home-data.py 根本没返回，屏幕上是一张只有账号名的空表。
			//
			// 改成**取每个账号的最新文章**：后端 bench[].latest 里已经有
			// title / url / publishedAt / words / usable，直接摊平按时间排。
			// 这比「近7天篇数」有用 —— 看到标题才知道这篇值不值得二创。
			//
			// 把表体先算成变量再交给 fold：内联写的话 h() 要叠 10 层括号，
			// 改一次错一次（这轮已经因为括号数错过三次）。
			const benchArts = []
			;(data.bench || []).forEach((acc) => {
				(acc.latest || []).forEach((a) => {
					benchArts.push({
						id: a.id,
						title: a.title || '（无标题）',
						url: a.url || '',
						at: a.publishedAt || '',
						usable: a.usable !== false,
						why: a.why || '',
						accName: acc.name || '',
						accState: acc.state || '',
						accStateLabel: acc.stateLabel || '',
						acc: acc            // 二创要整个账号对象
					})
				})
			})
			// 可用的排前，再按发布日期倒序
			benchArts.sort((x, y) => {
				if (x.usable !== y.usable) return x.usable ? -1 : 1
				return String(y.at).localeCompare(String(x.at))
			})
			const benchShow = benchArts.slice(0, 12)

			// 每一行先算出来，避免在 map 里再叠一层 h()
			const benchRows = benchShow.map((a) => {
				const titleCell = h('td', { style: D.mtd },
					h('span', {
						title: a.usable ? a.title : (a.title + '\u3000（' + (a.why || '不可用') + '）'),
						style: a.usable ? null : { opacity: .45 },
						role: a.url ? 'button' : null,
						onClick: a.url ? () => { window.open(a.url, '_blank', 'noopener,noreferrer') } : null
					}, a.title))
				const accCell = h('td', { style: D.mtdDim },
					h('span', { title: a.accStateLabel || '' }, a.accName),
					a.accState === 'stale' ? h('span', { style: D.benchStale }, '停更') : null)
				const dateCell = h('td', { style: D.mtdDim }, (a.at || '').slice(5) || '—')
				const actCell = h('td', { style: D.mtd },
					a.usable
						? h('span', {
							style: D.mtdAct, role: 'button',
							onClick: () => { if (props.onRemixBench) props.onRemixBench(a.acc) }
						}, '二创 →')
						: h('span', { style: { color: dim, fontSize: '11px' } }, '不可用'))
				return h('tr', { key: 'ba' + a.id }, titleCell, accCell, dateCell, actCell)
			})

			const benchHeadRow = h('tr', null,
				h('th', { style: D.mth }, '最新文章'),
				h('th', { style: D.mthN }, '账号'),
				h('th', { style: D.mthT }, '日期'),
				h('th', { style: D.mthT }, ''))

			const benchBody = benchArts.length === 0
				? h('div', { style: D.empty }, '还没有对标文章。到「对标账号」加几个号并采集一次。')
				: h('div', { style: D.miniTable },
					h('table', { style: D.mtable },
						h('thead', null, benchHeadRow),
						h('tbody', null, benchRows)))

			regions.push(fold('bench', '对标监测',
				(data.bench || []).length + ' 个账号 · 最新 ' + benchArts.length + ' 篇',
				benchBody))

			return h('div', { style: D.page }, head, regions)
		}

		function TopicLibrary(props) {
			const topics = props.topics || []
			const jobs = props.jobs || []
			const waiting = jobs.filter((j) => j.status === 'pending' || j.status === 'running')
			const statusLabel = { candidate: '候选', selected: '已选', writing: '写作中', done: '已完成', dropped: '已放弃' }

			// ── 「新」标识：生成后 24 小时内 ────────────────────────
			// 不用「是否今天」：那样 23:50 生成的选题到 00:00 就掉标，只挂了 10 分钟。
			// 改成按时间差算，满 24 小时才消失。
			// 用 created_at 不用 updated_at：后者被点开、改状态都会刷新，
			// 「新」会一直挂着不消失，失去意义。
			const NEW_MS = 24 * 60 * 60 * 1000
			const createdMs = (r) => {
				const t = Date.parse(String(r.created_at || '').replace(' ', 'T'))
				return Number.isFinite(t) ? t : NaN
			}
			const isNew = (r) => {
				const t = createdMs(r)
				if (!Number.isFinite(t)) return false
				const age = Date.now() - t
				return age >= 0 && age < NEW_MS
			}
			// 剩余时效，用于 tooltip 提示「还剩几小时」
			const newLeft = (r) => {
				const t = createdMs(r)
				if (!Number.isFinite(t)) return ''
				const left = NEW_MS - (Date.now() - t)
				if (left <= 0) return ''
				const h = Math.floor(left / 3600000)
				return h >= 1 ? '还剩 ' + h + ' 小时' : '还剩不到 1 小时'
			}

			// ── 已创作索引 ──────────────────────────────────────────
			// 为什么不能只看 topic_id：直接新建的草稿没有 topic_id（测试稿就是），
			// 那些稿子明明写过，却会被标成「未写」。所以补一条按标题兜底。
			// 标题取 best_title 优先，与草稿侧用的标题口径保持一致。
			const STAGE_ORDER = ['queued', 'draft', 'polished', 'reviewed', 'formatted', 'illustrated', 'draftbox']
			const draftsByTopic = {}
			const draftsByTitle = {}
			;(props.drafts || []).forEach((d) => {
				if (d.topic_id) {
					(draftsByTopic[d.topic_id] = draftsByTopic[d.topic_id] || []).push(d)
				}
				const t = String(d.title || '').trim()
				if (t) (draftsByTitle[t] = draftsByTitle[t] || []).push(d)
			})
			/** 返回该选题的草稿数组：先按 topic_id，再按标题兜底合并去重。 */
			const draftsOf = (r) => {
				const byId = draftsByTopic[r.id] || []
				const title = String(r.best_title || r.title || '').trim()
				const byTitle = (draftsByTitle[title] || []).filter(
					(d) => byId.every((x) => x.id !== d.id))
				return byId.concat(byTitle)
			}
			/** 汇总：篇数 + 最远阶段。 */
			const writtenInfo = (r) => {
				const ds = draftsOf(r)
				if (!ds.length) return null
				let far = -1
				ds.forEach((d) => {
					const i = STAGE_ORDER.indexOf(d.status)
					if (i > far) far = i
				})
				return { count: ds.length, stage: STAGE_ORDER[far] || '', stageLabel: DRAFT_LABEL[STAGE_ORDER[far]] || '' }
			}
			const kindLabel = { hot: '🔥 热点', evergreen: '🌲 常青', series: '📚 系列' }
			const sel = props.sel
			const D = {
				row: { border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', borderRadius: '10px', padding: '12px', marginTop: '10px' },
				k: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', marginBottom: '4px' },
				v: { fontSize: '12.5px', lineHeight: '1.7' },
				titleItem: { borderTop: '1px dashed var(--dsw-alias-border-l1)', paddingTop: '8px', marginTop: '8px' },
				star: { color: '#b54708', fontWeight: 600 }
			}

			// ── 筛选状态 ──
			const [q, setQ] = React.useState('')
			const [track, setTrack] = React.useState('全部')
			const [src, setSrc] = React.useState('全部')
			// 视图 tab：'all' 全部 / 'today' 今日。
			// 「今日」不单独存日期，直接和 day 联动——两处各存一份必然对不上。
			const [viewTab, setViewTab] = React.useState('all')
			const [day, setDay] = React.useState('')
			// 分页页码。筛选一变就回第 1 页，否则会出现「筛完只剩 3 条却停在第 5 页」的空白。
			const [page, setPage] = React.useState(0)
			const [openRefs, setOpenRefs] = React.useState({})
			const [note, setNote] = React.useState('')

			const flash = (m) => {
				setNote(m)
				window.setTimeout(() => setNote(''), 2400)
			}

			// created_at 是 'YYYY-MM-DD HH:MM:SS'，选题日期只取日期部分
			const dayOf = (r) => String(r.created_at || '').slice(0, 10)
			const uniq = (arr) => [...new Set(arr.filter(Boolean))]
			const tracks = uniq(topics.map((r) => r.track))
				.sort((a, b) => a.localeCompare(b, 'zh'))
			const srcs = uniq(topics.map((r) => r.source_platform))
				.sort((a, b) => a.localeCompare(b, 'zh'))
			const days = uniq(topics.map(dayOf)).sort()

			// 今天的日期字符串。用本地时区，和 created_at 的写入口径一致。
			const todayStr = (() => {
				const d = new Date()
				const p = (n) => String(n).padStart(2, '0')
				return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
			})()
			const todayCount = topics.filter((r) => dayOf(r) === todayStr).length

			const qq = q.trim().toLowerCase()
			const list = topics
				.filter((r) => track === '全部' || r.track === track)
				.filter((r) => src === '全部' || r.source_platform === src)
				.filter((r) => !day || dayOf(r) === day)
				.filter((r) => !qq || [r.title, r.best_title, r.angle, r.hook, r.source_title]
					.some((x) => String(x || '').toLowerCase().includes(qq)))

			// ── 分页（2026-11-27 加）──
			//
			// 为什么现在才加：此前 list.map(card) 一次渲染全部选题。
			// 库里已经攒了几十条，每张卡都带「发布前核验」「已写稿件」这些子块，
			// 一次性铺出来既卡又长。蓄到几百条时会明显拖慢首屏。
			//
			// 只在**渲染层**分页，不改数据获取：topics 本来就是整份传进来的
			// （外层 AppView 一次性拉全量给多个模块共用），
			// 这里按页切片就够，不用动接口。
			const PAGE_SIZE = 24
			const pageRows = list.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE)
			const pageCount = Math.max(1, Math.ceil(list.length / PAGE_SIZE))
			const gotoPage = (n) => setPage(Math.min(Math.max(0, n), pageCount - 1))

			const flames = (hot) => {
				const n = Number(hot) || 0
				if (n >= 1000000) return '🔥🔥🔥'
				if (n >= 100000) return '🔥🔥'
				return n > 0 ? '🔥' : ''
			}

			// 发布前核验：**只列能由真实字段推出的项**，不编通用套话。
			// 没有可核验项时不渲染这一块，避免每张卡都挂一段无信息量的提示。
			const checksOf = (r) => {
				const out = []
				if (r.needs_material) out.push('需要额外素材：正文开写前先补齐，否则这一段会空')
				if (!r.best_title) out.push('首选标题未定：发布前必须定下来')
				if (!r.reader_who && !r.author_role) out.push('缺「读者是谁 / 作者站位」：写稿会按通用口吻，共情打折')
				if (r.word_count && r.word_count >= 3000) out.push('篇幅 ' + r.word_count + ' 字：注意分段与留白，别一屏压满')
				if (r.status === 'dropped') out.push('已放弃：重新启用前先确认这个角度还成立')
				return out
			}

			// 参考依据：来源热点 1 条 + 候选标题 N 条，按实际有值的算。
			// 2026-11-09 修：原来只在 source_title 有值时才出这一条，
			// 而选题的 source_title 普遍为空 → 有 source_url 也看不到链接。
			// 现在改成「标题或链接任一有值就出」，链接单独可点。
			const refsOf = (r) => {
				const out = []
				const hasUrl = !!(r.source_url && String(r.source_url).trim())
				if (r.source_title || hasUrl) {
					out.push({
						label: '热点 · ' + (r.source_platform || '未知来源') +
							(r.source_date ? ' ' + r.source_date : '') +
							(r.source_hot ? ' · 热度 ' + fmtHot(r.source_hot) : ''),
						text: r.source_title || '',
						url: hasUrl ? String(r.source_url).trim() : ''
					})
				}
				const titles = parseJson(r.titles_json, [])
				if (titles.length) out.push({ label: '候选标题 · ' + titles.length + ' 条', text: '', url: '' })
				if (r.job_id != null) out.push({ label: '分析任务 · job #' + r.job_id, text: '', url: '' })
				return out
			}

			const sel2 = {
				padding: '5px 9px', borderRadius: '8px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)',
				background: 'var(--dsw-alias-bg-layer-1)', color: 'inherit', font: 'inherit', fontSize: '12.5px', outline: 'none'
			}
			const pill = { padding: '4px 11px', borderRadius: '999px', cursor: 'pointer', font: 'inherit', fontSize: '12.5px', background: 'transparent' }
			const badge = {
				fontSize: '10.5px', padding: '1px 7px', borderRadius: '999px',
				border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap'
			}
			const blkLabel = { fontSize: '11px', fontWeight: 650, color: 'var(--dsw-alias-label-secondary)', marginBottom: '2px' }
			const blkText = {
				fontSize: '12px', lineHeight: '1.65',
				display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden'
			}

			const copyOne = (r) => {
				const lines = [r.best_title || r.title]
				if (r.angle) lines.push('', '切入角度：' + r.angle)
				if (r.hook) lines.push('为什么值得写：' + r.hook)
				lines.push('', '赛道：' + (r.track || '未设') + '｜来源：' + (r.source_title || '无'))
				copyText(lines.join('\n'), () => flash('已复制到剪贴板'))
			}

			const card = (r) => {
				const checks = checksOf(r)
				const refs = refsOf(r)
				const open = !!openRefs[r.id]
				const title = r.best_title || r.title
				return h('div', {
					key: 't' + r.id,
					style: {
						border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', borderRadius: '11px',
						padding: '12px 13px', background: 'var(--dsw-alias-bg-layer-1)',
						display: 'flex', flexDirection: 'column', gap: '8px'
					}
				},
					// 头部：赛道 / 类型 / 热度 / 状态
					h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' } },
						// 「新」放最前面：当天生成的选题要一眼认出来
						isNew(r) ? h('span', {
							style: Object.assign({}, badge, {
								color: '#0b6bcb',
								borderColor: 'color-mix(in srgb, #0b6bcb 50%, transparent)',
								background: 'color-mix(in srgb, #0b6bcb 12%, transparent)',
								fontWeight: 700,
								letterSpacing: '0.5px'
							}),
							title: '生成于 ' + String(r.created_at || '').slice(5, 16) + '　' + newLeft(r)
						}, 'NEW') : null,
						r.track ? h('span', { style: Object.assign({}, badge, { color: 'var(--dsw-alias-label-primary)' }) }, r.track) : null,
						h('span', { style: badge }, kindLabel[r.kind] || r.kind || '选题'),
						r.source_hot ? h('span', { style: { fontSize: '11px' }, title: '来源热度 ' + fmtHot(r.source_hot) }, flames(r.source_hot)) : null,
						// 已创作标识：带篇数与最远阶段，不只是一个「已写」小标
						(() => {
							const w = writtenInfo(r)
							if (!w) return null
							return h('span', {
								style: Object.assign({}, badge, {
									color: '#1a7f37',
									borderColor: 'color-mix(in srgb, #1a7f37 45%, transparent)',
									background: 'color-mix(in srgb, #1a7f37 8%, transparent)',
									fontWeight: 600
								}),
								title: '这个选题已创作 ' + w.count + ' 篇，最远推进到「' + w.stageLabel + '」'
							}, '✓ 已写' + (w.count > 1 ? ' ' + w.count + ' 篇' : '') + ' · ' + w.stageLabel)
						})(),
						h('span', { style: Object.assign({}, badge, { marginLeft: 'auto' }) }, statusLabel[r.status] || r.status || '候选')),

					// 标题（首选标题优先）
					h('div', { style: { fontSize: '13.5px', fontWeight: 650, lineHeight: '1.5' } }, title),

					// 作者观点：选题的核心，排第一位。
					// 没有观点时必须显式提示——空着要能被看见，不能静默跳过，
					// 否则又回到「选题只有主题没有立场，写出来必然发散」的老路。
					h('div', null,
						h('div', { style: Object.assign({}, blkLabel, r.viewpoint ? null : { color: '#b54708' }) },
							'作者观点' + (r.viewpoint ? '' : '（未设，选题不合格）')),
						h('div', {
							style: Object.assign({}, blkText, r.viewpoint ? null : {
								color: '#b54708', fontStyle: 'italic'
							})
						}, r.viewpoint || '这个选题没有观点，只有主题。写出来会发散——补一句能被反驳的判断句。')),

					// 写作切入角度
					r.angle ? h('div', null,
						h('div', { style: blkLabel }, '写作切入角度'),
						h('div', { style: blkText }, r.angle)) : null,

					// 为什么值得写（读者处境，不是作者立场）
					r.hook ? h('div', null,
						h('div', { style: blkLabel }, '读者为什么点'),
						h('div', { style: blkText }, r.hook)) : null,

					// 发布前核验
					checks.length ? h('div', {
						style: {
							borderLeft: '3px solid #b54708', paddingLeft: '8px',
							background: 'color-mix(in srgb, #b54708 6%, transparent)', borderRadius: '4px',
							padding: '5px 8px'
						}
					},
						h('div', { style: { fontSize: '11px', fontWeight: 650, color: '#b54708', marginBottom: '2px' } }, '发布前核验'),
						checks.map((c, i) => h('div', { key: 'c' + i, style: { fontSize: '11.5px', lineHeight: '1.6' } }, '· ' + c))) : null,

					// 参考依据（可折叠）
					refs.length ? h('div', null,
						h('button', {
							type: 'button',
							style: {
								padding: '0', border: 'none', background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
								font: 'inherit', fontSize: '11.5px', cursor: 'pointer'
							},
							onClick: () => setOpenRefs((o) => Object.assign({}, o, { [r.id]: !o[r.id] }))
						}, (open ? '▾ ' : '▸ ') + '参考依据 · ' + refs.length + ' 条'),
						open ? h('div', { style: { marginTop: '5px', display: 'flex', flexDirection: 'column', gap: '4px' } },
							refs.map((f, i) => h('div', { key: 'r' + i, style: { fontSize: '11.5px', lineHeight: '1.55' } },
								h('span', { style: { color: 'var(--dsw-alias-label-secondary)' } }, f.label),
								f.text ? h('div', { style: { color: 'var(--dsw-alias-label-secondary)' } }, f.text) : null,
								f.url ? h('a', {
									href: f.url, target: '_blank', rel: 'noreferrer noopener',
									style: {
										fontSize: '11.5px', color: '#0b6bcb', textDecoration: 'none',
										borderBottom: '1px solid color-mix(in srgb, #0b6bcb 40%, transparent)',
										width: 'fit-content', marginTop: '2px'
									},
									title: f.url
								}, '打开原文 ↗') : null))) : null) : null,

					// 操作：主操作靠右，次要操作在它左边。
					// 「去创作」是主操作，用实心主色区分；其余保持描边。
					//
					// 2026-11-21：主操作从「去创作（只切面板）」改成「去创作（带选题）」
					// 与「详情」并列 —— 用户反馈点详情里的【去创作】没有反应，
					// 因为那个按钮当时只改 selected 状态。现在两处入口都直接进创作台。
					h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center',
						marginTop: 'auto', paddingTop: '10px', flexWrap: 'wrap',
						justifyContent: 'flex-end' } },
						h('button', {
							style: Object.assign({}, S.mini, {
								// 主按钮：实心底 + 反白字，与其余三个拉开层级
								background: 'var(--dsw-alias-label-primary)',
								color: 'var(--dsw-alias-bg-layer-1)',
								borderColor: 'var(--dsw-alias-label-primary)',
								fontWeight: 650
							}),
							type: 'button', disabled: !!props.busy,
							title: '把这个选题带进创作台，填好配置后点【开始创作】才真的开写',
							onClick: () => props.onCreateDraft(r)
						}, '去创作'),
						h('button', { style: S.mini, type: 'button', onClick: () => copyOne(r) }, '复制'),
						h('button', { style: S.mini, type: 'button', onClick: () => props.onOpen(r) }, '详情'),
						h('button', { style: S.mini, type: 'button', onClick: () => props.onRemove(r) }, '移除')))
			}

			return h('div', { style: { display: 'flex', flexDirection: 'column', minHeight: 0, flex: '1 1 auto', position: 'relative' } },
				h('div', { style: S.head },
					h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
						h('h1', { style: S.h1 }, '选题库'),
						// 一键生成今日选题：投递指令给 Agent，走四步加工流程
						h('button', {
							style: Object.assign({}, S.mini, {
								marginLeft: 'auto',
								background: 'var(--dsw-alias-label-primary)',
								color: 'var(--dsw-alias-bg-layer-1)',
								borderColor: 'var(--dsw-alias-label-primary)',
								fontWeight: 650
							}),
							type: 'button',
							disabled: !!props.busy,
							onClick: () => props.onGenerateDaily()
						}, '生成今日选题')),
					h('p', { style: S.sub }, props.loading
						? '正在读取 SQLite…'
						: '共 ' + topics.length + ' 个选题方案（一个方案 = 一个角度，不是一个标题）。'
							+ (waiting.length ? '待分析 ' + waiting.length + ' 条。' : '')
							+ ' 筛选后 ' + list.length + ' 条。'),
					// 视图 tab：全部 / 今日。
					// 「今日」把 day 设成今天，日期框会跟着变——用户能看见当前筛选条件是什么，
					// 而不是像以前那样切了 tab 但日期框还是空白，看着像没生效。
					h('div', { style: { display: 'flex', gap: '4px', marginTop: '10px' } },
						h('button', {
							type: 'button',
							style: Object.assign({}, pill, viewTab === 'all' ? S.tabOn : S.tabOff),
							onClick: () => { setViewTab('all'); setDay(''); setPage(0) }
						}, '全部 ' + topics.length),
						h('button', {
							type: 'button',
							style: Object.assign({}, pill, viewTab === 'today' ? S.tabOn : S.tabOff),
							onClick: () => { setViewTab('today'); setDay(todayStr); setPage(0) }
						}, '今日 ' + todayCount)),
					// 筛选行：日期 / 赛道 / 来源 / 搜索 / 结果数
					h('div', { style: Object.assign({}, S.stageHead, { marginTop: '8px' }) },
						h('input', {
							type: 'date', value: day, style: sel2,
							min: days[0] || undefined, max: days[days.length - 1] || undefined,
							// 手动改日期时 tab 切回「全部」——否则 tab 显示「今日」但日期是别的日子，
							// 两个控件互相打架，用户看不出到底按哪个筛。
							onChange: (ev) => { setDay(ev.target.value); setViewTab('all'); setPage(0) }
						}),
						day ? h('button', {
							style: Object.assign({}, pill, S.tabOff), type: 'button',
							onClick: () => { setDay(''); setViewTab('all'); setPage(0) }
						}, '全部日期') : null,
						h('select', { style: sel2, value: track, onChange: (ev) => { setTrack(ev.target.value); setPage(0) } },
							h('option', { value: '全部' }, '全部赛道'),
							tracks.map((t) => h('option', { key: t, value: t }, t))),
						h('select', { style: sel2, value: src, onChange: (ev) => { setSrc(ev.target.value); setPage(0) } },
							h('option', { value: '全部' }, '全部来源'),
							srcs.map((t) => h('option', { key: t, value: t }, t))),
						h('input', {
							style: Object.assign({}, S.search, { marginTop: 0, maxWidth: '240px' }),
							placeholder: '搜索标题、角度、来源…', value: q, onChange: (ev) => { setQ(ev.target.value); setPage(0) }
						}),
						h('span', { style: { fontSize: '12.5px', color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap' } },
							(track === '全部' ? '全部赛道' : track) + ' ' + list.length + ' 条选题'),
						note ? h('span', {
							style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap' }
						}, note) : null)),
				h('div', { style: S.body },
					props.error ? h('div', { style: S.err }, '数据层不可用：' + props.error) : null,
					waiting.length
						? h('div', { style: Object.assign({}, S.placeholder, { marginBottom: '12px' }) },
							'待分析 ' + waiting.length + ' 条：' + waiting.map((j) => j.title).join('、').slice(0, 90) + '…'
							+ ' —— 让 Agent 跑选题分析后，会在这里变成选题方案。')
						: null,
					topics.length === 0 && !props.loading
						? h('div', { style: S.placeholder }, '还没有选题方案。到「每日热榜」或「爆文库」点【生成选题】入队，再由 Agent 跑选题 skill 产出。')
						: !list.length
							? h('div', { style: S.placeholder }, '没有匹配的选题（共 ' + topics.length + ' 条）')
							: h('div', null,
								h('div', { style: Object.assign({}, S.grid, { gridTemplateColumns: 'repeat(auto-fill, minmax(336px, 1fr))' }) },
									pageRows.map(card)),
								// 翻页条：只有一页时不渲染，省地方也少一处噪音
								pageCount > 1
									? h('div', {
										style: {
											display: 'flex', gap: '8px', alignItems: 'center',
											justifyContent: 'center', padding: '12px 0 4px',
											fontSize: '12.5px', color: 'var(--dsw-alias-label-secondary)'
										}
									},
										h('button', {
											type: 'button', disabled: page === 0,
											style: Object.assign({}, S.mini, page === 0 ? { opacity: .45 } : null),
											onClick: () => gotoPage(page - 1)
										}, '上一页'),
										h('span', null, '第 ' + (page + 1) + ' / ' + pageCount + ' 页 · 共 ' + list.length + ' 条'),
										h('button', {
											type: 'button', disabled: page >= pageCount - 1,
											style: Object.assign({}, S.mini, page >= pageCount - 1 ? { opacity: .45 } : null),
											onClick: () => gotoPage(page + 1)
										}, '下一页'))
									: null)),

				// 详情抽屉
				sel ? h('div', { style: S.drawer },
					h('button', { style: S.close, type: 'button', onClick: () => props.onOpen(null), title: '关闭' }, '✕'),
					h('div', { style: S.drawerHead },
						h('h2', { style: { margin: 0, fontSize: '16.5px', fontWeight: 650 } }, sel.title),
						h('div', { style: { marginTop: '8px', display: 'flex', gap: '6px', flexWrap: 'wrap' } },
							h('span', { style: S.tag }, kindLabel[sel.kind] || sel.kind || '—'),
							h('span', { style: S.tag }, sel.persona || '通用'),
							h('span', { style: S.tag }, sel.track || '未设赛道'),
							h('span', { style: S.tag }, sel.skill || '未记技能'))),
					h('div', { style: S.drawerBody },

						// ── 新流程字段（2026-11-08 起）：方向 / 读者三问 / 四维评分 ──
						// 有新字段就优先显示新的——旧的 angle/hook/payoff 是模板拼接的套话，
						// 信息量远低于新流程产出的结构化内容。
						sel.topic_role ? h('div', { style: S.block },
							h('div', { style: S.blockTitle }, '选题方向'),
							h('div', { style: S.doc }, sel.topic_role),
							// 这个方向要兑现成什么样（2026-11-30 加）：
							// 用户看选题时该知道「选了实用，正文就必须给 N 条能照做的」，
							// 否则只看到一个方向名，判断不了这条选题到底成不成。
							DIRECTION_MUST[String(sel.topic_role || '').trim()] ? h('div', {
								style: Object.assign({}, S.doc, { marginTop: '6px', opacity: .85 })
							}, '正文必须兑现：' + DIRECTION_MUST[String(sel.topic_role || '').trim()]) : null,
							sel.public_theme ? h('div', { style: Object.assign({}, S.doc, { marginTop: '6px', opacity: .85 }) },
								'公共命题：' + sel.public_theme) : null) : null,

						// 四维评分：一眼看出这个选题强在哪、弱在哪
						(() => {
							const dims = [
								['情绪势能', sel.score_emotion],
								['差异化', sel.score_difference],
								['受众基数', sel.score_audience],
								['时效窗口', sel.score_window],
							]
							const has = dims.some((x) => x[1] != null && x[1] > 0)
							if (!has) return null
							const passed = (sel.score_emotion >= 3 || sel.score_audience >= 3)
							const excellent = passed && sel.score_difference >= 3
							const verdict = excellent ? '优秀' : (passed ? '及格' : '不合格')
							const color = excellent ? '#1a7f37' : (passed ? '#b54708' : '#c0392b')

							const bar = (n, v) => h('span', {
								key: n,
								style: {
									width: '14px', height: '6px', borderRadius: '3px',
									background: n <= (v || 0)
										? 'var(--dsw-alias-label-primary)'
										: 'color-mix(in srgb, var(--dsw-alias-label-primary) 15%, transparent)'
								}
							})

							const row = (label, v) => h('div', {
								key: label, style: { display: 'flex', alignItems: 'center', gap: '8px' }
							},
								h('span', { style: { fontSize: '11.5px', width: '62px', color: 'var(--dsw-alias-label-secondary)' } }, label),
								h('span', { style: { display: 'flex', gap: '2px' } },
									[1, 2, 3, 4, 5].map((n) => bar(n, v))))

							return h('div', { style: S.block },
								h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
									h('div', { style: S.blockTitle }, '四维评分'),
									h('span', {
										style: Object.assign({}, S.tag, { color: color, borderColor: color, fontWeight: 650 })
									}, verdict)),
								h('div', { style: { display: 'flex', flexDirection: 'column', gap: '5px', marginTop: '6px' } },
									dims.map((d) => row(d[0], d[1]))))
						})(),

						// 读者三问：这是新流程的核心，回答「为观众服务」
						(sel.reader_why_click || sel.reader_what_get || sel.reader_why_share) ? h('div', { style: S.block },
							h('div', { style: S.blockTitle }, '读者三问'),
							[
								['为什么点开', sel.reader_why_click],
								['读完得到什么', sel.reader_what_get],
								['为什么会转发', sel.reader_why_share],
							].filter(([, v]) => v).map(([label, v]) => h('div', {
								key: label, style: { marginTop: '6px' }
							},
								h('div', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' } }, label),
								h('div', { style: S.doc }, v)))) : null,

						// 读者是谁 + 作者站位（2026-11-27 加）
						// 这两个字段是「对谁说话、站哪说话」，决定共情成不成。
						// 生成时没想清楚就留空——这里**如实标出来**，而不是假装它已经想好了。
						(sel.reader_who || sel.author_role) ? h('div', { style: S.block },
							h('div', { style: S.blockTitle }, '读者与作者站位'),
							sel.reader_who ? h('div', { style: { marginTop: '6px' } },
								h('div', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' } }, '读者是谁'),
								h('div', { style: S.doc }, sel.reader_who)) : null,
							sel.author_role ? h('div', { style: { marginTop: '6px' } },
								h('div', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' } }, '作者站在哪'),
								h('div', { style: S.doc }, sel.author_role)) : null) : null,

						// 缺读者/作者站位：醒目提示（不静默补假值）
						(!sel.reader_who && !sel.author_role) ? h('div', {
							style: Object.assign({}, S.block, {
								border: '1px solid #b54708', borderRadius: '8px',
								background: 'color-mix(in srgb, #b54708 7%, transparent)'
							})
						},
							h('div', { style: { fontSize: '11.5px', color: '#b54708', lineHeight: '1.6' } },
								'⚠ 这条选题没写「读者是谁」和「作者站位」——写稿时只能按通用口吻写，共情会打折。建议回到选题阶段补上，或生成时重新写。')) : null,

						// 素材拆解：这条选题是从什么素材加工来的
						(() => {
							const facts = parseJson(sel.material_facts, [])
							const missing = parseJson(sel.material_missing, [])
							if (!facts.length && !missing.length) return null
							return h('div', { style: S.block },
								h('div', { style: S.blockTitle }, '素材拆解'),
								facts.length ? h('div', null,
									h('div', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' } }, '已知事实 ' + facts.length + ' 条'),
									h('div', { style: S.doc }, facts.map((f, k) => h('div', { key: 'f' + k }, '· ' + f)))) : null,
								missing.length ? h('div', { style: { marginTop: '8px' } },
									h('div', { style: { fontSize: '11px', color: '#b54708' } }, '缺口 ' + missing.length + ' 条（写作前要补）'),
									h('div', { style: S.doc }, missing.map((f, k) => h('div', { key: 'm' + k }, '· ' + f)))) : null)
						})(),

						// 旧字段兜底：没有新字段时才显示
						(!sel.topic_role && sel.angle) ? h('div', { style: S.block },
							h('div', { style: S.blockTitle }, '切入角度'),
							h('div', { style: S.doc }, sel.angle)) : null,

						(!sel.reader_why_click && sel.hook) ? h('div', { style: S.block },
							h('div', { style: S.blockTitle }, '为何可能点'),
							h('div', { style: S.doc }, sel.hook)) : null,

						(!sel.reader_what_get && sel.payoff) ? h('div', { style: S.block },
							h('div', { style: S.blockTitle }, '兑现：正文必须提供什么'),
							h('div', { style: S.doc }, sel.payoff)) : null,

						// 候选标题：同样兼容「对象」与「纯字符串」两种元素格式
						parseJson(sel.titles_json, []).length ? h('div', { style: S.block },
							h('div', { style: S.blockTitle }, '候选标题 ' + parseJson(sel.titles_json, []).length + ' 条'),
							h('div', null, parseJson(sel.titles_json, []).map((t, i) => {
								const isStr = typeof t === 'string'
								const text = isStr ? t : (t.title || '')
								const meta = isStr ? [] : [t.style ? '风格：' + t.style : '',
									t.formula ? '公式：' + t.formula : '',
									t.chars ? t.chars + ' 字' : '',
									t.payoff ? '兑现：' + t.payoff : ''].filter(Boolean)
								const isBest = isStr ? (text === sel.best_title)
									: (t.best || t.title === sel.best_title)
								return h('div', { key: 'ti' + i, style: i ? D.titleItem : null },
									h('div', { style: D.v },
										isBest ? h('span', { style: D.star }, '★ 首选 ') : null,
										text),
									meta.length ? h('div', { style: D.k }, meta.join(' · ')) : null)
							}))) : null,

						// 摘要候选
						parseJson(sel.digests_json, []).length ? h('div', { style: S.block },
							h('div', { style: S.blockTitle }, '摘要候选'),
							h('div', null, parseJson(sel.digests_json, []).map((d, i) => h('div', { key: 'di' + i, style: i ? D.titleItem : null },
								h('div', { style: D.v }, typeof d === 'string' ? d : (d.text || JSON.stringify(d))))))) : null,

						// 大纲：元素可能是对象 {heading,words,gist}，也可能是纯字符串。
						// 两种都要渲染——早期数据存的是字符串数组，
						// 只按对象读会显示成一排空的「1. 2. 3.」（2026-11-08 修）
						parseJson(sel.outline_json, []).length ? h('div', { style: S.block },
							h('div', { style: S.blockTitle }, '大纲预览'),
							h('div', null, parseJson(sel.outline_json, []).map((o, i) => {
								const line = (typeof o === 'string')
									? o
									: (o.heading || '') + (o.words ? '（' + o.words + ' 字）' : '')
										+ (o.gist ? '：' + o.gist : '')
								return h('div', { key: 'oi' + i, style: D.v }, (i + 1) + '. ' + line)
							}))) : null,

						// 工作量 / 素材
						h('div', { style: S.block },
							h('div', { style: S.blockTitle }, '工作量与素材'),
							h('div', { style: D.v },
								[sel.word_count ? '预计 ' + sel.word_count + ' 字' : '',
									sel.effort ? '工作量 ' + sel.effort : '',
									sel.needs_material ? '需要额外素材：是' : '需要额外素材：否']
									.filter(Boolean).join(' · ') || '—')),

						// 来源热点
						h('div', { style: S.block },
							h('div', { style: S.blockTitle }, '来源热点'),
							h('div', { style: D.v }, sourceTextOf(sel) || '（无来源：手工添加的选题）'),
							sel.source_platform || sel.source_date || sel.source_hot
								? h('div', { style: D.k },
									[sel.source_platform || '', sel.source_date || '',
										sel.source_hot ? '热度 ' + fmtHot(sel.source_hot) : '']
										.filter(Boolean).join(' · '))
								: null,
							sel.source_url
								? h('a', {
									href: sel.source_url, target: '_blank', rel: 'noreferrer noopener',
									style: Object.assign({}, S.mono, { display: 'inline-block', marginTop: '4px' })
								}, '打开原文')
								: null,
							h('div', { style: Object.assign({}, D.k, { marginTop: '6px' }) },
								'素材 key：' + (sel.source_key || '—') + '｜job #' + (sel.job_id ?? '—'))),

						h('div', { style: S.block },
							h('div', { style: S.blockTitle }, '下一步'),
							// 2026-11-21 修：原来这个位置只有一颗按钮，文字在
							// 「去创作 / 取消选定」之间切换，点「去创作」只是把状态改成
							// selected，人还停在选题库里 —— 用户点完以为没反应。
							// 现在拆成两颗：主操作直接进创作台，「取消选定」降级成描边按钮。
							h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' } },
								h('button', {
									style: Object.assign({}, S.btn, {
										marginTop: 0,
										background: 'var(--dsw-alias-label-primary)',
										color: 'var(--dsw-alias-bg-layer-1)',
										borderColor: 'var(--dsw-alias-label-primary)',
										fontWeight: 650
									}),
									type: 'button', disabled: !!props.busy,
									onClick: () => props.onCreateDraft(sel)
								}, '去创作'),
								sel.status === 'selected'
									? h('button', {
										style: Object.assign({}, S.btn, { marginTop: 0 }),
										type: 'button',
										onClick: () => props.onStatus(sel, 'candidate')
									}, '取消选定')
									: null),
							h('div', { style: Object.assign({}, S.doc, { marginTop: '8px', fontSize: '11.5px' }) },
								'点【去创作】把这个选题带进创作台：主题、素材、观点都已填好，'
									+ '你再确认写作技能与风格，点【开始创作】才真正动笔。'))
					)
				) : null
			)
		}

		// ── 全文阅读弹窗 ──
		// 稿件在宿主磁盘上，前端读不了，所以走 /api/workbench/draft-content 由 node 半读出来。
		// node 半优先返回 article.html（排版阶段的真产物）；没有就用 mdToHtml 现转。
		const ARTICLE_CSS = `
.wb-article { font-size: 15px; line-height: 1.95; color: var(--dsw-alias-label-primary); }
.wb-article h1 { font-size: 22px; line-height: 1.4; margin: 0 0 18px; font-weight: 700; }
.wb-article h2 { font-size: 18px; margin: 28px 0 12px; font-weight: 650; padding-left: 10px; border-left: 3px solid var(--dsw-alias-label-primary); }
.wb-article h3 { font-size: 16px; margin: 22px 0 10px; font-weight: 650; }
.wb-article p { margin: 0 0 16px; }
.wb-article strong { font-weight: 650; }
.wb-article blockquote { margin: 18px 0; padding: 12px 16px; border-left: 3px solid var(--dsw-alias-border-l1);
  background: color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent); color: var(--dsw-alias-label-secondary); }
.wb-article blockquote p { margin: 0; }
.wb-article ul { margin: 0 0 16px; padding-left: 22px; }
.wb-article li { margin: 6px 0; }
.wb-article figure.wb-ph { margin: 18px 0; }
.wb-article .wb-ph-box { height: 84px; border: 1px dashed var(--dsw-alias-border-l1); border-radius: 8px;
  display: flex; align-items: center; justify-content: center; color: var(--dsw-alias-label-secondary); font-size: 12px; }
/* 待配图占位框：也用于**创作台预览**（那里容器不是 .wb-article，是 C.preview）。
   不加这一条的话，创作台里 placeholder 会渲染成没样式的裸 div。
   2026-11-18 加：用户反馈「位图是一个烂图」，实际是还没配图时浏览器显示破图图标。 */
.wb-ph-box { min-height: 84px; margin: 18px 0; padding: 12px 16px;
  border: 1px dashed color-mix(in srgb, var(--dsw-alias-label-primary) 28%, transparent);
  border-radius: 8px; display: flex; align-items: center; justify-content: center;
  color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.6;
  text-align: center; background: color-mix(in srgb, var(--dsw-alias-label-primary) 3%, transparent); }
.wb-article figcaption { margin-top: 6px; font-size: 12px; color: var(--dsw-alias-label-secondary); text-align: center; }
.wb-article .wb-cap { display: block; opacity: .8; }
.wb-article img { max-width: 100%; }
/* 创作进度条的「进行中」呼吸动画：只改透明度，不动布局，避免重排 */
@keyframes dswWbPulse {
  0%, 100% { opacity: .35; }
  50% { opacity: 1; }
}
`

		function TextPreview(props) {
			const [mode, setMode] = React.useState('render')      // render | source
			const M = {
				overlay: {
					position: 'fixed', inset: 0, background: 'rgba(0,0,0,.38)', zIndex: 9999,
					display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '24px'
				},
				box: {
					width: '760px', maxWidth: '100%', height: '86vh', display: 'flex', flexDirection: 'column',
					background: 'var(--dsw-alias-bg-layer-1)', borderRadius: '14px',
					border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', boxShadow: '0 18px 48px rgba(0,0,0,.22)',
					color: 'var(--dsw-alias-label-primary)'
				},
				head: { padding: '14px 18px 12px', borderBottom: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', display: 'flex', alignItems: 'center', gap: '10px' },
				title: { fontSize: '15.5px', fontWeight: 650, flex: '1 1 auto' },
				meta: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' },
				seg: { display: 'flex', gap: '0', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', borderRadius: '8px', overflow: 'hidden' },
				segOn: { padding: '4px 12px', font: 'inherit', fontSize: '12px', cursor: 'pointer', border: 0, background: 'var(--dsw-alias-label-primary)', color: 'var(--dsw-alias-bg-layer-1)' },
				segOff: { padding: '4px 12px', font: 'inherit', fontSize: '12px', cursor: 'pointer', border: 0, background: 'transparent', color: 'inherit' },
				body: { flex: '1 1 auto', overflow: 'auto', padding: '20px 26px' },
				pre: { margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word', font: '12.5px/1.8 ui-monospace, SFMono-Regular, Menlo, monospace', color: 'var(--dsw-alias-label-secondary)' },
				foot: { padding: '10px 18px', borderTop: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', display: 'flex', justifyContent: 'flex-end', gap: '8px' },
				btn: { padding: '7px 16px', borderRadius: '8px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', background: 'transparent', color: 'inherit', font: 'inherit', cursor: 'pointer' },
				primary: { padding: '7px 18px', borderRadius: '8px', border: '1px solid var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-label-primary)', color: 'var(--dsw-alias-bg-layer-1)', font: 'inherit', fontWeight: 600, cursor: 'pointer' }
			}
			const ready = !props.loading && !props.error
			return h('div', {
				style: M.overlay,
				onClick: (ev) => { if (ev.target === ev.currentTarget) props.onClose() }
			},
				h('div', { style: M.box },
					h('style', null, ARTICLE_CSS),
					h('div', { style: M.head },
						h('div', { style: M.title }, props.title || '全文'),
					props.layoutStale ? h('span', { style: M.meta }, '最新正文 · 排版待更新') : null,
						props.file
							? h('div', { style: M.meta },
								mode === 'source' && props.sourceFile ? props.sourceFile : props.file)
							: null,
						ready ? h('div', { style: M.seg },
							h('button', {
								style: mode === 'render' ? M.segOn : M.segOff, type: 'button',
								onClick: () => setMode('render')
							}, '排版'),
							h('button', {
								style: mode === 'source' ? M.segOn : M.segOff, type: 'button',
								onClick: () => setMode('source')
							}, '源码')) : null),
					h('div', { style: M.body },
						props.loading
							? h('div', { style: { color: 'var(--dsw-alias-label-secondary)' } }, '正在读取…')
							: props.error
								? h('div', { style: S.err }, props.error)
								: mode === 'source'
									? h('pre', { style: M.pre },
										props.text || '（这篇没有 markdown 源文件，只有排版产物 article.html）')
									: h('div', {
										className: 'wb-article',
										dangerouslySetInnerHTML: { __html: placeholderToBox(props.html || '') }
									})),
					h('div', { style: M.foot },
						h('button', {
							style: M.primary, type: 'button', disabled: props.loading || !!props.error,
							onClick: () => copyRich(props.html || '', props.text || '',
								(msg) => props.onToast(msg || '已复制带格式正文，可直接粘贴到公众号编辑器'),
								(msg) => props.onToast(msg))
						}, '复制到公众号'),
						h('button', {
							style: M.btn, type: 'button',
							onClick: () => {
								const t = props.text || ''
								if (!t) { props.onToast('没有源码可复制（这篇只有排版产物）'); return }
								copyText(t, () => props.onToast('已复制 markdown 源码'))
							}
						}, '复制源码'),
						h('button', { style: M.btn, type: 'button', onClick: props.onClose }, '关闭')))
			)
		}

		// 封面 URL：兼容两种存法。
		// 新数据存完整相对路径（drafts/xxx/imgs/cover.png），老数据只存文件名（cover.png）。
		// 以前一律拼「草稿目录 + cover」，新数据就会被拼成两遍，返回 404 → 破图。
		// 把宿主上的绝对路径转成 workspace 相对路径。
		//
		// 为什么需要（2026-11-21）：灵感笔记的参考图存的是后端落盘后的绝对路径
		// （C:\data\test\materials\inbox\x.png），而 /api/workbench/asset
		// 只接受相对路径 —— 绝对路径会被 resolve 到 workspace 之外，判 403，
		// 界面表现为裂图。
		//
		// 判据：路径里出现 /materials/ 或 \materials\ 就切到那一段。
		// 找不到就原样返回（让后端报错，而不是前端瞎猜一个路径）。
		function relToWorkspace(full) {
			const t = String(full || '').replace(/\\/g, '/')
			if (!t) return ''
			// 已经是相对路径（不以盘符或 / 开头）
			if (!/^[A-Za-z]:/.test(t) && t.charAt(0) !== '/') return t
			const m = t.match(/\/(materials|drafts|image-studio|workbench)\//)
			if (m) return t.slice(m.index + 1)
			return t
		}

		function coverUrl(row) {
			const cov = String((row && row.cover) || '').trim()
			if (!cov) return ''
			// 已经是完整相对路径：直接用
			if (cov.indexOf('/') >= 0) return '/api/workbench/asset?p=' + encodeURIComponent(cov)
			// 只有文件名：拼上草稿目录
			const dir = String((row && row.path) || '')
			const base = dir && !dir.endsWith('/') ? dir + '/' : dir
			return '/api/workbench/asset?p=' + encodeURIComponent(base + cov)
		}

		// ── 创作库：列表 + 详情抽屉 + 阶段推进 ──
		// 说明：封面是宿主上的文件路径，前端不能直接读，所以列表里只做一个占位标记，
		// 路径在详情抽屉里显示（将来走 /api/file 之类的文件路由再渲染缩略图）。
		// ── 创作配置抽屉 ──
		// 这个组件是整个「不全自动」改造的核心：它把「写什么」和「怎么写」显式摊开，
		// 用户不点「开始创作」就什么都不会发生。
		//
		// 为什么是抽屉不是弹窗：配置项有 7 组，弹窗会溢出；抽屉能贴右侧滚动，
		// 而且填配置时还能看到左边的列表。
		//
		// preset 来自选题库（去创作带入），也可能为空（手工新建）。
		// BEGIN SHARED WRITING
		const draftWritingFocus = (draft) => {
			let cfg = {}
			try { cfg = JSON.parse(draft.config_json || '{}') || {} } catch { /* 旧稿仍可从独立字段读取 */ }
			return Object.assign({}, cfg, {
				id: draft.id, title: draft.title, from: draft.status, topicId: draft.topic_id,
				theme: draft.theme, requirement: draft.requirement, thesis: draft.viewpoint,
				materials: draft.materials, skill: draft.skill, skillClass: draft.skill_class,
				articleForm: cfg.articleForm || draft.article_form || '',
				structureType: cfg.structureType || draft.structure_type || '',
				// 时效复核（2026-11-23 加）：写作指令据此判断「动笔前要不要重搜」
				topicWindow: draft.topic_window, topicCreatedAt: draft.topic_created_at
			})
		}
		// END SHARED WRITING

		function initialWritingSkill(skill, track) {
			if (WRITABLE_SKILLS.some((entry) => entry.name === skill)) return skill
			// 默认统一墨鱼方法论，不再按赛道分流到娱乐/卡兹克。
			// 墨鱼是自研底座，管「什么算写得好」；赛道差异交给选题方向与风格，不交给技能。
			return 'moyu-writer'
		}

		function DraftConfig(props) {
			const preset = props.preset || {}
			const [form, setForm] = React.useState(() => ({
				theme: preset.theme || '',
				materials: preset.materials || '',
				requirement: preset.requirement || '',
				thesis: preset.thesis || '',
				// 文章骨架：Agent 在「出骨架」阶段生成后回填，也可人手填。
				// 存下来是为了让后续阶段（写正文、审稿）都对着同一份骨架走。
				skeleton: preset.config && preset.config.skeleton ? preset.config.skeleton : '',
				// 选题的切入角度：只作为「个人观点」的可选参考，不自动写入
				angle: preset.angle || '',
				skill: initialWritingSkill(preset.skill, preset.genre),
				// 改配置时把上次选的字数/风格带回来，否则重开抽屉会被重置成默认
				wordKey: preset.config && preset.config.wordKey ? preset.config.wordKey : (preset.config && preset.config.words ? 'custom' : 'medium'),
				words: preset.config && preset.config.words ? preset.config.words : 1350,
				// 风格库的 code（如 MS-006）。空串 = 不用风格。
				styleCode: preset.config && preset.config.styleCode ? preset.config.styleCode : '',
				styleKind: preset.config && preset.config.styleKind ? preset.config.styleKind : '',
				genre: preset.genre || AUTO_GENRE,
				// 发布账号（2026-12-01 加）：这篇要发到哪个公众号。
				// 存**槽号**（不是名字）——名字会改，槽号不会。
				// 空串 = 未指定；配图时回退按赛道推断（见 article-images.py）。
				accountSlot: preset.accountSlot || ''
			}))
			const [busy, setBusy] = React.useState(false)
			const [showMaterials, setShowMaterials] = React.useState(!!preset.materials)
			const [showSkeleton, setShowSkeleton] = React.useState(
				!!(preset.config && preset.config.skeleton))
			// 素材 <300 字视为偏薄：骨架第②步「吃透素材」需要足够事实，
			// 否则 Agent 只能编，或者只能写空话。
			const matThin = form.materials.trim().length < 300
			const set = (k, v) => setForm((f) => Object.assign({}, f, { [k]: v }))


			// 风格库：从数据层拉，按赛道优先排序
			const [styleList, setStyleList] = React.useState([])
			// 风格选择区按「个人 / 系统」分 tab，与「风格库」页的组织保持一致。
			// 默认停在已选风格所属的那个 tab；没选过就停在「系统」。
			const [styleTab, setStyleTab] = React.useState(
				preset.config && preset.config.styleKind === 'personal' ? '个人' : '系统')
			const [styleLoading, setStyleLoading] = React.useState(true)
			// 【AI生成】切入角度/人设/观点的加载态（2026-11-28 加）
			const [genLoading, setGenLoading] = React.useState(false)
			// 配置是否就绪（2026-12-01 加）：发布账号下拉要靠 WORKBENCH_SETTINGS
			// 里的 wechatN* 才能列出账号。那份数据由 AppView 挂载时的
			// reloadSettings() 异步加载 —— 如果用户很快点进创作台（或者那次请求慢/失败），
			// 下拉里就只剩「（未指定）」一项，**看起来能选、实际选不到任何账号**，
			// 于是建出来的草稿 account_slot 永远是空（实测踩过：用户以为选了号，库里是 NULL）。
			//
			// 这里自己兜一次：进创作台时如果还没读到微信账号，主动拉一遍设置。
			// 拉到就 setAccReady(true) 触发重渲染，下拉立刻有账号可选。
			const [cfgReady, setCfgReady] = React.useState(() => (wechatAccounts() || []).length > 0)
			React.useEffect(() => {
				if ((wechatAccounts() || []).length > 0) { setCfgReady(true); return undefined }
				let alive = true
				reloadSettings()
					.then(() => { if (alive) setCfgReady((wechatAccounts() || []).length > 0) })
					.catch(() => { if (alive) setCfgReady(false) })
				return () => { alive = false }
			}, [])
			React.useEffect(() => {
				let alive = true
				apiGet('/api/workbench/styles?kind=all')
					.then((d) => { if (alive) setStyleList(d.styles || []) })
					.catch(() => { if (alive) setStyleList([]) })
					.finally(() => { if (alive) setStyleLoading(false) })
				return () => { alive = false }
			}, [])

			const wordPreset = WORD_PRESETS.find((w) => w.key === form.wordKey)
			const curSkill = WRITING_SKILLS.find((s) => s.name === form.skill) || WRITABLE_SKILLS[0]
			const curStyle = styleList.find((s) => s.code === form.styleCode) || null
			// 技能与风格是否配套。**只在真会打架时才提示**，不做「不等于默认值就警告」。
			//
			// 2026-11-28 修：原来只要「所选风格 ≠ 技能 defaultStyle」就弹警告，
			// 于是「墨鱼 + 中年感悟风格」也被拦——可墨鱼自己就写着「不限题材」、
			// covers 为空（只给判断标准，不给步骤划分），它跟任何风格都不冲突。
			// defaultStyle 的语义是「不选时用这个」，不是「只许用这个」。
			// 那种误报会让用户以为选错了，白白不敢用自己想要的风格。
			//
			// 现在只保留**有实际冲突依据**的一条：
			//   A 类技能要过 aws 加粗配额，而卡兹克体禁加粗 —— 两边真的会打架。
			const styleMismatch = (() => {
				if (!form.styleCode) return null
				const wantStyle = styleList.find((x) => x.code === curSkill.defaultStyle)
				if (!wantStyle || form.styleCode === wantStyle.code) return null
				// 唯一会真冲突的组合：A 类（aws 配额要求加粗）+ 禁加粗的风格
				if (curSkill.klass === 'A' && wantStyle.name.indexOf('卡兹克') >= 0) {
					return {
						wantName: wantStyle.name,
						curName: curStyle ? curStyle.name : form.styleCode,
						why: 'A 类技能要过 aws 加粗配额，而卡兹克体禁加粗，两边会打架。'
					}
				}
				return null
			})()
			// 适用赛道相同的排前面；其余保持后端顺序（used_count 降序）
			const sortedStyles = React.useMemo(() => {
				const g = form.genre
				// 排序优先级：
				//   ① 墨鱼风格（MS-008）永远第一 —— 用户要求（2026-11-23）。
				//      它的 track 是「社会民生」，只按赛道排的话写别的赛道就沉下去了，
				//      所以这里给它硬置顶，不看赛道。
				//   ② 其余按「赛道是否匹配」排，匹配的在前。
				//   ③ 最后用 code 兜底，保证每次渲染顺序一致，不会跳来跳去。
				const PINNED_STYLE = 'MS-008'
				return styleList.slice().sort((a, b) => {
					const ap = a.code === PINNED_STYLE ? 0 : 1
					const bp = b.code === PINNED_STYLE ? 0 : 1
					if (ap !== bp) return ap - bp
					const am = a.track && g && a.track === g ? 0 : 1
					const bm = b.track && g && b.track === g ? 0 : 1
					if (am !== bm) return am - bm
					return String(a.code || '').localeCompare(String(b.code || ''))
				})
			}, [styleList, form.genre])
			// 当前 tab 下要显示的风格
			const tabStyles = sortedStyles.filter((s) => (s.kind === 'personal' ? '个人' : '系统') === styleTab)
			const countOf = (t) => sortedStyles.filter((s) => (s.kind === 'personal' ? '个人' : '系统') === t).length

			const M = {
				overlay: {
					// 不贴边：四周留 24px，垂直居中。原来是 justifyContent:'flex-end'
					// + box 高度 100%，顶部会顶到应用标题栏，X 和窗口关闭键重合，
					// 用户点 X 把整个软件关了（2026-11-08 修）。
					position: 'fixed', inset: 0, background: 'rgba(0,0,0,.32)', zIndex: 9998,
					display: 'flex', alignItems: 'center', justifyContent: 'center',
					padding: '24px', boxSizing: 'border-box'
				},
				box: {
					// 居中浮层：四周边框 + 圆角 + 居中投影。
					// 原来的 borderLeft / -16px 阴影是抽屉式（靠右贴边）的写法，
					// 改成居中后必须换成全边框 + 居中投影，否则左边框和阴影方向都是错的。
					width: '560px', maxWidth: '100%',
					maxHeight: '100%', height: 'auto',
					display: 'flex', flexDirection: 'column',
					borderRadius: '14px', overflow: 'hidden',
					background: 'var(--dsw-alias-bg-layer-1)',
					border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)',
					boxShadow: '0 18px 48px rgba(0,0,0,.22)',
					color: 'var(--dsw-alias-label-primary)'
				},
				head: { padding: '16px 20px 12px', borderBottom: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)' },
				title: { fontSize: '15.5px', fontWeight: 650 },
				sub: { marginTop: '5px', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', lineHeight: '1.6' },
				body: { flex: '1 1 auto', overflow: 'auto', padding: '14px 20px 20px', display: 'flex', flexDirection: 'column', gap: '12px' },
				// 字段卡片（2026-12-01 改）：
				// 原来 label 与输入框只差 7px、字段之间只靠 body 的 16px 间距分隔，
				// 整页像「一堆字贴着几个框」，分不清哪段说明属于哪个字段。
				// 现在每个字段是一张浅底卡片：边框 + 内边距 + 左侧色条，自成一块。
				group: {
					display: 'flex', flexDirection: 'column', gap: '8px',
					padding: '12px 14px', borderRadius: '10px',
					border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 12%, transparent)',
					borderLeft: '3px solid color-mix(in srgb, var(--dsw-alias-label-primary) 22%, transparent)',
					background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 3%, transparent)'
				},
				label: { fontSize: '12.5px', fontWeight: 650, letterSpacing: '0.2px' },
				labelRow: { display: 'flex', alignItems: 'center', gap: '6px', justifyContent: 'space-between' },
				input: {
					width: '100%', boxSizing: 'border-box', padding: '8px 10px', borderRadius: '8px',
					border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)',
					background: 'var(--dsw-alias-bg-layer-1)',
					color: 'inherit', font: 'inherit', outline: 'none'
				},
				area: {
					width: '100%', boxSizing: 'border-box', minHeight: '80px', resize: 'vertical',
					padding: '8px 10px', borderRadius: '8px',
					border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)',
					background: 'var(--dsw-alias-bg-layer-1)',
					color: 'inherit', font: 'inherit', outline: 'none', lineHeight: '1.65'
				},
				hint: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', lineHeight: '1.6' },
				chips: { display: 'flex', gap: '6px', flexWrap: 'wrap' },
				chip: {
					padding: '5px 12px', borderRadius: '8px', cursor: 'pointer', font: 'inherit',
					fontSize: '12.5px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)',
					background: 'transparent', color: 'var(--dsw-alias-label-secondary)'
				},
				chipOn: {
					border: '1px solid var(--dsw-alias-label-primary)',
					color: 'var(--dsw-alias-label-primary)', fontWeight: 600
				},
				card: {
					textAlign: 'left', padding: '9px 11px', borderRadius: '9px', cursor: 'pointer',
					font: 'inherit', display: 'flex', flexDirection: 'column', gap: '3px',
					border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', background: 'transparent', color: 'inherit'
				},
				cardOn: {
					border: '1px solid var(--dsw-alias-label-primary)',
					background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent)'
				},
				cardTitle: { fontSize: '12.5px', fontWeight: 600 },
				cardHint: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)', lineHeight: '1.5' },
				mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '10.5px', color: 'var(--dsw-alias-label-secondary)' },
				counter: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)', fontVariantNumeric: 'tabular-nums' },
				mini: {
					alignSelf: 'flex-start', fontSize: '11.5px', padding: '4px 9px',
					borderRadius: '7px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)',
					background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
					cursor: 'pointer', marginBottom: '6px'
				},
				slider: { width: '100%', margin: '2px 0' },
				fold: {
					border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', borderRadius: '9px',
					padding: '9px 11px', cursor: 'pointer', background: 'transparent',
					color: 'inherit', font: 'inherit', textAlign: 'left', display: 'flex',
					alignItems: 'center', gap: '6px', fontSize: '12.5px'
				},
				foot: {
					padding: '12px 20px', borderTop: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)',
					display: 'flex', alignItems: 'center', gap: '8px', flex: '0 0 auto'
				},
				btn: {
					padding: '8px 16px', borderRadius: '9px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)',
					background: 'transparent', color: 'inherit', font: 'inherit', cursor: 'pointer'
				},
				primary: {
					padding: '8px 20px', borderRadius: '9px',
					border: '1px solid var(--dsw-alias-label-primary)',
					background: 'var(--dsw-alias-label-primary)',
					color: 'var(--dsw-alias-bg-layer-1)', font: 'inherit', fontWeight: 600, cursor: 'pointer'
				},
				primaryOff: {
					padding: '8px 20px', borderRadius: '9px',
					border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)',
					background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
					font: 'inherit', cursor: 'default'
				}
			}

			const confirmSkeleton = cfgBool('confirmSkeleton', false)
			const canStart = form.theme.trim().length > 0 && !busy
			const matLen = form.materials.length

			// 提交：把选中风格的完整 Markdown 一起带走。
			// 为什么带全文而不只带 code：风格可能被改或归档，草稿要能复现当时的写法。
			const submit = async () => {
				if (!canStart) return
				if (typeof props.onStart !== 'function') {
					// 挂载处传的是 onStart（不是 onSubmit）。写错名字会静默无反应，
					// 所以这里显式报错，别让它装成「一切正常」。
					window.alert('内部错误：创作配置没有接上提交回调 onStart')
					return
				}
				setBusy(true)
				try {
					await props.onStart({
						draftId: preset.draftId || null,
						topicId: preset.topicId || null,
						thesis: form.thesis.trim(),
						theme: form.theme.trim(),
						materials: form.materials.trim(),
						requirement: form.requirement.trim(),
						skill: form.skill,
						skillClass: curSkill.klass,
						title: form.theme.trim().slice(0, 40),   // 标题由主题派生（草稿标题输入框已删）
						genre: form.genre === AUTO_GENRE ? '' : form.genre,
						// 发布账号（2026-12-01 加）：把用户选的账号带进建稿，
						// 落到 drafts.account_slot。配图靠它决定用哪个号的角色。
						accountSlot: (function () {
							const v = form.accountSlot ? Number(form.accountSlot) : ''
							// 诊断日志（排查「选了账号但没存上」用）：F12 能看到这一段
							console.log('[发布账号] submit: form.accountSlot =', JSON.stringify(form.accountSlot),
								'→ 提交值 =', JSON.stringify(v),
								'| 可选账号 =', JSON.stringify((wechatAccounts() || []).map((a) => a.slot)))
							return v
						})(),
						config: Object.assign({}, preset.config || {}, {
							titleSource: 'theme',   // 标题一律由主题派生（草稿标题字段已删）
							words: form.words,
							wordKey: form.wordKey,
							styleCode: form.styleCode,
							styleName: curStyle ? curStyle.name : '',
							styleKind: curStyle ? curStyle.kind : '',
							skeleton: form.skeleton.trim(),
							styleBody: curStyle ? (curStyle.body_md || '') : ((preset.config || {}).styleCode === form.styleCode ? ((preset.config || {}).styleBody || '') : '')
						})
					})
				} finally {
					setBusy(false)
				}
			}

			const inline = !!props.inline


			// inline 模式下不画遮罩、不画外框，直接铺进父容器；
			// 弹窗模式保持原样（居中、有边框、有投影）。
			const shell = inline
				? { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0,
					background: 'transparent', color: 'var(--dsw-alias-label-primary)' }
				: M.box

			return h('div', { style: inline ? { flex: '1 1 auto', minHeight: 0, display: 'flex' } : M.overlay },
				h('div', { style: shell },
					inline ? null : h('div', { style: M.head },
						h('div', { style: M.title },
							preset.draftId ? '创作配置 · 改已有稿'
								: preset.topicId ? '创作配置 · 来自选题' : '创作配置'),
						h('div', { style: M.sub },
							preset.draftId
								? '点「另建重写稿」会保留原稿，按当前配置新建一篇。'
								: preset.topicId
									? '已把选题的主题、素材与观点带入下面。改完点「开始创作」才会真正写。'
									: '选技能与风格，填主题，点「开始创作」才会真正写。')),

					h('div', { style: M.body },
						// ── ① 写作技能 ──
						h('div', { style: M.group },
							h('div', { style: M.label }, '写作技能'),
							h('div', { style: M.chips },
								// 用 WRITABLE_SKILLS 而不是 WRITING_SKILLS：只有它做了 pinned 排序。
								// 之前这里直接用原数组，导致 moyu-writer 的 pinned 标记白加了，
								// 墨鱼还是排在最后一位（2026-11-24 修）。
								WRITABLE_SKILLS.map((s) => h('button', {
									key: s.name, type: 'button',
									style: Object.assign({}, M.chip, form.skill === s.name ? M.chipOn : null),
									title: s.hint,
									onClick: () => {
										// 切技能时联动默认风格：技能与风格同源，成套用才不出错。
										// 只在该技能声明了 defaultStyle 且库里真有这个风格时才切。
										const want = s.defaultStyle
										const has = want && styleList.some((x) => x.code === want)
										setForm((f) => Object.assign({}, f, {
											skill: s.name,
											...(has ? { styleCode: want } : {})
										}))
										if (has) {
											const sd = styleList.find((x) => x.code === want)
											if (props.onToast) props.onToast('已按技能自动选风格：' + (sd ? sd.name : want))
										}
									}
								}, s.title + ' · ' + s.klass))),
							h('div', { style: M.hint },
								h('span', { style: M.mono }, curSkill.name),
								' ｜ ' + curSkill.hint)),

						// ── ② 创作风格（接风格库）──
						h('div', { style: M.group },
							h('div', { style: M.labelRow },
								h('div', { style: M.label }, '创作风格'),
								h('div', { style: M.counter }, styleLoading ? '读取中…' : (sortedStyles.length + ' 个可选'))),
							h('div', { style: M.hint },
								'风格是一份完整的写作提示词，选中后会把全文送进写作指令。不选则按技能默认。'),
							styleLoading
								? h('div', { style: M.hint }, '正在读取风格库…')
								: h('div', { style: { display: 'flex', flexDirection: 'column', gap: '7px' } },
									// tab 切换：个人 / 系统。带各自数量，一眼看出哪个库里有东西。
									h('div', { style: M.chips },
										['个人', '系统'].map((t) => h('button', {
											key: t, type: 'button',
											style: Object.assign({}, M.chip, styleTab === t ? M.chipOn : null),
											onClick: () => setStyleTab(t)
										}, t + '（' + countOf(t) + '）'))),
									tabStyles.length === 0
										? h('div', { style: M.hint },
											styleTab === '个人'
												? '还没有自建风格。到「风格库」→「个人」建一份，或切到「系统」用内置的。'
												: '系统库里没有风格。')
										: h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '7px', maxHeight: '230px', overflowY: 'auto' } },
											// 具体风格在前、「不用风格」在最后（2026-11-24 改）：
											// 原来「不用风格」插在最前，把置顶的墨鱼风格挤到了第 2 位。
											tabStyles.map((s) => h('button', {
												key: s.code, type: 'button',
												style: Object.assign({}, M.card, form.styleCode === s.code ? M.cardOn : null),
												title: s.desc || '',
												onClick: () => {
													set('styleCode', s.code)
													// 顺手记住 kind，下次打开配置能停回正确的 tab
													setForm((f) => Object.assign({}, f, { styleKind: s.kind }))
												}
											},
												h('div', { style: { display: 'flex', alignItems: 'center', gap: '5px' } },
													h('span', { style: M.cardTitle }, s.name),
													s.kind === 'system' ? h('span', { style: Object.assign({}, M.mono, { marginLeft: 'auto' }) }, '内置') : null),
												h('div', { style: M.cardHint }, s.desc || '暂无描述'),
												s.track ? h('div', { style: Object.assign({}, M.mono, { marginTop: '2px' }) }, s.track) : null))
											.concat(styleTab === '系统' ? [
												h('button', {
													key: '__none__', type: 'button',
													style: Object.assign({}, M.card, !form.styleCode ? M.cardOn : null),
													onClick: () => set('styleCode', '')
												},
													h('div', { style: M.cardTitle }, '不用风格'),
													h('div', { style: M.cardHint }, '按写作技能的默认语气写'))
											] : []))),
							curStyle ? h('div', { style: M.hint },
								'已选 ' + curStyle.code + '｜正文 ' + (curStyle.body_md || '').length + ' 字符，写作时整份送进指令。') : null,
							// 技能与风格不配套时提示（不阻止，只提醒）。
							// 典型冲突：A 类技能要求每 100 字一处加粗，而长文体禁加粗。
							styleMismatch ? h('div', {
								style: {
									fontSize: '11.5px', lineHeight: '1.6', padding: '7px 9px', borderRadius: '7px',
									color: '#b54708', background: 'color-mix(in srgb, #b54708 8%, transparent)'
								}
							}, '⚠ 当前技能「' + curSkill.title + '」推荐用风格「' + styleMismatch.wantName +
								'」，你选的是「' + styleMismatch.curName + '」。'
								+ styleMismatch.why + '　可以继续，但检查器会按技能的尺子卡。') : null),

						// ── ③ 主题 ──
						h('div', { style: M.group },
							h('div', { style: M.label }, '主题 *'),
							h('textarea', {
								style: Object.assign({}, M.area, { minHeight: '70px' }),
								value: form.theme,
								placeholder: '你想写什么？输入主题或核心观点…',
								onChange: (ev) => set('theme', ev.target.value)
							}),
							h('div', { style: M.hint }, '必填。一句话说清写什么即可，Agent 会按它定角度。')),

						// ── ③b 发布账号（2026-12-01 加）──
						// 放在主题后面：先定「写什么」，再定「发到哪个号」。
						// 这一项决定配图用哪只角色（每个号可以固定一个配图角色），
						// 选错号 = 整组图换成别人的角色，所以给的是明确下拉，不靠猜。
						//
						// ⚠️ 这里必须处理「账号列表为空」的情况（踩过）：
						// 配置还没加载完时下拉只剩「未指定」，用户以为选了号、
						// 实际什么都没选，建出来的草稿 account_slot 是空。
						// 所以空列表时把下拉禁用 + 写明原因，不给「假装能选」的机会。
						(function () {
							const accs = wechatAccounts() || []
							return h('div', { style: M.group },
								h('div', { style: M.label }, '发布账号'),
								accs.length
									? h('select', {
										style: M.area,
										value: form.accountSlot,
										onChange: (ev) => set('accountSlot', ev.target.value)
									},
										h('option', { value: '' }, '（未指定 · 配图时按赛道推断）'),
										accs.map((a) => h('option', {
											key: 'acc' + a.slot, value: String(a.slot)
										}, a.name)))
									: h('div', {
										style: Object.assign({}, M.area, {
											display: 'flex', alignItems: 'center',
											color: 'var(--dsw-alias-label-secondary)', fontSize: '12.5px'
										})
									}, cfgReady ? '还没有可用公众号账号，先去「设置 → 公众号账号」添加'
										: '正在读取公众号账号…'),
								h('div', { style: M.hint },
									accs.length
										? '这篇要发到哪个公众号。定了它，配图就会用该号配置的角色做固定风格出图。'
										: '账号列表读不到就没法指定归属，配图只能用默认角色。'))
						})(),

						// ── ④ 参考素材（可选，折叠）──
						h('div', { style: M.group },
							h('button', {
								style: M.fold, type: 'button',
								onClick: () => setShowMaterials((v) => !v)
							}, (showMaterials ? '▾ ' : '▸ ') + '参考素材（骨架第②步）',
								form.materials
									? h('span', { style: { fontSize: '11px', color: matThin ? '#b54708' : 'var(--dsw-alias-label-secondary)' } },
										(matThin ? '⚠ 仅 ' : '') + matLen + ' 字')
									: h('span', { style: { fontSize: '11px', color: '#b54708' } }, '⚠ 未填')),
							showMaterials ? h('div', { style: M.group },
								h('div', { style: M.hint },
									'把正文复制粘贴进来。输入网址无法识别，需要自己打开链接复制内容。'),
								matThin ? h('div', {
									style: {
										fontSize: '11.5px', lineHeight: '1.6', padding: '7px 9px', borderRadius: '7px',
										color: '#b54708', background: 'color-mix(in srgb, #b54708 8%, transparent)'
									}
								}, '素材偏薄（' + matLen + ' 字，建议 ≥300）。骨架第②步「吃透素材」需要足够的事实：'
									+ '时间、数字、原话、动作。素材不够时 Agent 只能编，或者只能写空话。'
									+ '可以先补素材，或在生成时要求它联网查证。') : null,
								h('textarea', {
									style: M.area, value: form.materials, maxLength: 5000,
									placeholder: '请复制正文文本粘贴到此处…',
									onChange: (ev) => set('materials', ev.target.value)
								}),
								h('div', { style: Object.assign({}, M.hint, { textAlign: 'right' }) },
									matLen + ' / 5000')
							) : null),

						// 【你的立场】（2026-12-01 加）——替代原来那个名字。
						// 原名「中心判断或读者承诺」，用户看不懂「中心判断」指什么（实测反馈）。
						// 它在库里的字段是 topics.viewpoint / drafts.viewpoint，内容确实是
						// 「作者对这件事的判断」——例如「缺人不等于零门槛，先看清门槛再决定」，
						// 是一句有立场的话，不是内容描述。所以直接叫「你的立场」最准确。
						// 这一项会作为「**你的立场**」传给写稿，是文章立得住的关键；
						// 不写也能写，但容易写成没有观点的通稿。
						h('div', { style: M.group },
							h('div', { style: M.label }, '你的立场'),
							h('textarea', {
								style: Object.assign({}, M.area, { minHeight: '72px' }),
								value: form.thesis,
								placeholder: '这件事你怎么看？一句有立场的话，比如「缺人不等于零门槛，先看清门槛再决定」',
								onChange: (ev) => set('thesis', ev.target.value)
							}),
							h('div', { style: M.hint }, '选填。写了它，文章才有自己的判断；不写则由 Agent 从素材里提炼（容易写成没有观点的通稿）。')),
						h('div', { style: M.group },
							h('div', { style: Object.assign({}, M.label, { justifyContent: 'space-between' }) },
								h('span', null, '创作要求（可选）'),
								// 【AI生成】（2026-11-28 改）：真调文本模型（同步 API），
								// 据「主题 + 中心判断 + 对标原文」产出 切入角度 + 作者人设 + 观点，
								// 只给建议、可改。走 image-gen.py 的 text_chat，与绘图台润色同一通道。
								h('button', {
									style: M.mini, type: 'button',
									disabled: genLoading,
									title: '调 AI 据主题/你的立场/原文，生成一份创作要求建议（可改）',
									onClick: async () => {
										const t = String(form.theme || '').trim()
										if (!t) { if (props.onToast) props.onToast('先填主题，再生成'); return }
										setGenLoading(true)
										try {
											// 素材正文：从 form.materials 里抽「原文」部分。
											// 对标文章进来时 materials 里是「写作底线 + 原文」，
											// 这里整段给模型，它会自己看；太长后端会截断到 5000 字。
											const mat = String(form.materials || '').trim()
											const r = await apiPost('/api/workbench/gen-angle', {
												topic: t,
												thesis: String(form.thesis || '').trim(),
												material: mat
											})
											if (!r || r.ok === false) {
												throw new Error((r && r.error) || '生成失败')
											}
											set('requirement', String(r.plan || '').trim())
											if (props.onToast) props.onToast('已生成观点方案，请按你的判断改过再用')
											if (props.onToast) props.onToast('已生成，请按你的判断改过再用')
										} catch (err) {
											if (props.onToast) props.onToast('生成失败：' + String((err && err.message) || err))
										} finally {
											setGenLoading(false)
										}
									}
								}, genLoading ? '生成中…' : 'AI生成')),
							form.angle && !form.requirement ? h('button', { style: M.mini, type: 'button',
								onClick: () => set('requirement', form.angle) }, '采用选题角度') : null,
							h('textarea', { style: M.area, value: form.requirement, placeholder: '可填写切入场景、叙述视角或材料使用要求',
								onChange: (ev) => set('requirement', ev.target.value) })),

						// ── ⑥ 文章骨架（骨架第④步，可留空由 Agent 生成）──
						h('div', { style: M.group },
							h('button', {
								style: M.fold, type: 'button',
								onClick: () => setShowSkeleton((v) => !v)
							}, (showSkeleton ? '▾ ' : '▸ ') + '文章骨架（可选）',
								form.skeleton ? h('span', { style: M.counter }, '已填') : null),
							showSkeleton ? h('div', { style: M.group },
								h('div', { style: M.hint },
									(confirmSkeleton ? '留空时先生成大纲，等你确认后写正文。' : '留空时自动生成大纲并继续写正文。')
									+ '已有想法可直接写在这里，会跳过生成、直接按它写。'),
								h('textarea', {
									style: Object.assign({}, M.area, { minHeight: '96px' }), value: form.skeleton,
									placeholder: '每行写一个段落要回答的问题或要引用的材料',
									onChange: (ev) => set('skeleton', ev.target.value)
								})) : null),

						// ── ⑥ 字数控制 ──
						h('div', { style: M.group },
							h('div', { style: M.labelRow },
								h('div', { style: M.label }, '字数控制'),
								h('div', { style: M.counter }, '当前：' + (wordPreset ? wordPreset.min + '~' + wordPreset.max : form.words) + ' 字')),
							h('div', { style: M.chips },
								WORD_PRESETS.map((w) => h('button', {
									key: w.key, type: 'button',
									style: Object.assign({}, M.chip, form.wordKey === w.key ? M.chipOn : null),
									onClick: () => setForm((f) => Object.assign({}, f, {
										wordKey: w.key, words: Math.round((w.min + w.max) / 2)
									}))
								}, w.label + ' ' + w.min + '~' + w.max))),
							h('input', {
								style: M.slider, type: 'range', min: 100, max: 10000, step: 100,
								value: form.words,
								onChange: (ev) => setForm((f) => Object.assign({}, f, {
									words: Number(ev.target.value), wordKey: 'custom'
								}))
							}),
							h('div', { style: M.hint }, '目标 ' + form.words + ' 字。拖滑杆可越过三档微调。'))),

					h('div', { style: M.foot },
						h('div', { style: Object.assign({}, M.hint, { marginRight: 'auto' }) },
							'生成后可预览全文，编辑后点「保存」更新排版'),
						inline ? null : h('button', {
							style: M.btn, type: 'button', disabled: busy, onClick: props.onClose
						}, '取消'),
						h('button', {
							style: canStart ? M.primary : M.primaryOff,
							type: 'button', disabled: !canStart, onClick: submit
						}, busy ? '正在提交…' : (preset.draftId ? '另建重写稿' : '开始创作'))))
			)
		}

		// ── 文字风格库 ────────────────────────────────────────────────
		// 与生图工作台那个「风格库」不是一回事：那是图片画风（handraw 367 个），
		// 这是**文字语气**，是写作技能之下的变体。所以两个模块同名但不同维度。

		// ── 创作台样式 ──
		const C = {
			page: { display: 'flex', gap: '0', height: '100%', minHeight: 0, alignItems: 'stretch' },
			// 左栏固定 420px：再宽就挤右侧预览，再窄表单会折行
			left: { flex: '0 0 520px', display: 'flex', flexDirection: 'column',
				minHeight: 0, borderRight: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 14%, transparent)' },
			leftHead: { padding: '16px 18px 10px', flex: '0 0 auto' },
			leftTitle: { fontSize: '15px', fontWeight: 650 },
			leftSub: { marginTop: '4px', fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)' },
			leftBody: { flex: '1 1 auto', overflow: 'auto', padding: '4px 18px 16px',
				display: 'flex', flexDirection: 'column', gap: '15px' },
			leftFoot: { flex: '0 0 auto', padding: '12px 18px 16px',
				borderTop: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 14%, transparent)' },
			group: { display: 'flex', flexDirection: 'column', gap: '6px' },
			label: { fontSize: '12.5px', fontWeight: 600 },
			labelRow: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' },
			hint: { fontSize: '11.5px', lineHeight: 1.6, color: 'var(--dsw-alias-label-secondary)' },
			counter: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap' },
			warn: { color: '#b54708' },
			chips: { display: 'flex', gap: '6px', flexWrap: 'wrap' },
			chip: { padding: '5px 11px', borderRadius: '999px', cursor: 'pointer', font: 'inherit',
				fontSize: '12px', background: 'transparent',
				border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)',
				color: 'var(--dsw-alias-label-secondary)' },
			chipOn: { border: '1px solid var(--dsw-alias-label-primary)',
				color: 'var(--dsw-alias-label-primary)', fontWeight: 600 },
			input: { width: '100%', boxSizing: 'border-box', padding: '8px 11px', borderRadius: '8px',
				border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 22%, transparent)',
				background: 'transparent', color: 'inherit', font: 'inherit', fontSize: '12.5px' },
			textarea: { minHeight: '96px', resize: 'vertical', lineHeight: 1.7,
				fontFamily: 'inherit' },
			styleGrid: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '6px',
				maxHeight: '180px', overflowY: 'auto' },
			styleCard: { padding: '8px 10px', borderRadius: '8px', cursor: 'pointer', font: 'inherit',
				textAlign: 'left', background: 'transparent',
				border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 18%, transparent)' },
			styleCardOn: { border: '1px solid var(--dsw-alias-label-primary)',
				background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent)' },
			styleName: { fontSize: '12px', fontWeight: 560, whiteSpace: 'nowrap',
				overflow: 'hidden', textOverflow: 'ellipsis' },
			styleMeta: { fontSize: '10.5px', marginTop: '2px',
				color: 'var(--dsw-alias-label-secondary)' },
			// ── 进度条（居中一条）──
			progWrap: { display: 'flex', flexDirection: 'column', alignItems: 'center',
				justifyContent: 'center', minHeight: '62vh', padding: '0 24px', gap: '14px' },
			progStage: { fontSize: '15px', fontWeight: 600 },
			// 进度条外框：给墨鱼留出站的位置。
			// track 自己带 overflow:hidden（防止填充条溢出圆角），
			// 但墨鱼要露在条外面，所以把定位容器放在外面一层。
			// paddingTop 要跟着墨鱼尺寸走：56px 的墨鱼有一半在条上方，
			// 留 40px 才不会被上面的标题压住。
			progTrackWrap: { position: 'relative', width: '100%', maxWidth: '520px',
				paddingTop: '40px' },
			progTrack: { width: '100%', height: '6px', borderRadius: '3px',
				overflow: 'hidden',
				background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 13%, transparent)' },
			progFill: { height: '100%', borderRadius: '3px',
				background: 'var(--dsw-alias-label-primary)', transition: 'width .5s ease' },
			progMeta: { fontSize: '12.5px', color: 'var(--dsw-alias-label-secondary)' },
			progHint: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', opacity: 0.8 },
			// ── 文章预览顶栏 ──
			previewBar: { display: 'flex', alignItems: 'center', gap: '8px',
				paddingBottom: '10px', marginBottom: '12px',
				borderBottom: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 10%, transparent)' },
			miniPri: { padding: '4px 11px', borderRadius: '7px', cursor: 'pointer', font: 'inherit',
				fontSize: '11.5px', fontWeight: 600, whiteSpace: 'nowrap',
				border: '1px solid var(--dsw-alias-label-primary)',
				background: 'var(--dsw-alias-label-primary)', color: 'var(--dsw-alias-bg-layer-1)' },
			editorWrap: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 },
			editorArea: { flex: '1 1 auto', width: '100%', boxSizing: 'border-box', minHeight: '420px',
				padding: '14px 16px', borderRadius: '8px', resize: 'none',
				border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)',
				background: 'transparent', color: 'inherit', font: 'inherit',
				fontSize: '12.5px', lineHeight: 1.85,
				fontFamily: 'ui-monospace, Consolas, "Courier New", monospace' },
			editMsg: { fontSize: '11.5px', padding: '6px 0', color: 'var(--dsw-alias-label-secondary)' },
			previewTag: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)' },
			fields: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px 18px',
				padding: '12px 0 14px', marginBottom: '4px',
				borderBottom: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 10%, transparent)' },
			fieldBlock: { display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0 },
			fieldTitle: { fontSize: '11.5px', fontWeight: 600,
				color: 'var(--dsw-alias-label-secondary)' },
			fieldValue: { fontSize: '12.5px', lineHeight: 1.7, wordBreak: 'break-word' },
			fieldHint: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)',
				wordBreak: 'break-all' },
			previewWrap: { paddingTop: '14px' },
			primary: { width: '100%', padding: '10px', borderRadius: '9px', cursor: 'pointer',
				border: '1px solid var(--dsw-alias-label-primary)',
				background: 'var(--dsw-alias-label-primary)', color: 'var(--dsw-alias-bg-layer-1)',
				font: 'inherit', fontSize: '13px', fontWeight: 650 },
			primaryOff: { width: '100%', padding: '10px', borderRadius: '9px', cursor: 'default',
				border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)',
				background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
				font: 'inherit', fontSize: '13px', fontWeight: 600 },
			err: { marginBottom: '8px', fontSize: '11.5px', color: '#b42318' },
			right: { flex: '1 1 auto', display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0 },
			rightHead: { display: 'flex', justifyContent: 'space-between', alignItems: 'center',
				gap: '12px', padding: '16px 22px 10px', flex: '0 0 auto' },
			rightTitle: { fontSize: '15px', fontWeight: 650 },
			stageChip: { padding: '2px 9px', borderRadius: '999px', fontSize: '11.5px',
				border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 24%, transparent)' },
			mini: { padding: '4px 10px', borderRadius: '7px', cursor: 'pointer', font: 'inherit',
				fontSize: '11.5px', background: 'transparent',
				border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 22%, transparent)',
				color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap' },
			rightBody: { flex: '1 1 auto', overflow: 'auto', padding: '0 22px 22px', minHeight: 0 },
			empty: { padding: '48px 0', textAlign: 'center', color: 'var(--dsw-alias-label-secondary)' },
			preview: { fontSize: '14px', lineHeight: 1.95, maxWidth: '720px', margin: '0 auto' }
		}

		// ── 创作台：左配置 / 右预览 ──
		// 左栏复用 DraftConfig（inline 模式），字段与弹窗天然一致。
		//
		// 右侧三态（2026-11-13 重做）：
		//   ① 没有进行中的稿 → 空态，提示去左边填
		//   ② 正在写（还没有正文）→ 居中一条进度条，显示阶段 + 百分比 + 字数
		//   ③ 写完了（有正文）→ 直接显示文章预览
		// 之前是三态混在一个分支里，结果「还没有开始写」和进度同时出现。
		function ComposeStudio(props) {
			const [preset, setPreset] = React.useState(props.preset || {})
			const [draftId, setDraftId] = React.useState((props.preset || {}).draftId || null)
			// 每次「带新预设进来」都加一，用来重建左侧配置面板。
			//
			// 为什么需要（2026-11-21 修）：外层 composePreset 变了，但 ComposeStudio
			// 只在挂载时读一次 props.preset（上面那行 useState 的初始值）。
			// 从选题库点【去创作】切到创作台时，组件如果没被卸载（面板是同一个、
			// 只是 props 变了），左栏还停在上一次的内容——看起来跳过去了，
			// 填的却是旧选题。用户的原话是「点了应该直接跳到创作台」，
			// 实际表现是跳了但没带过去。
			const [presetSeq, setPresetSeq] = React.useState(0)
			const lastPresetRef = React.useRef(props.preset)
			React.useEffect(() => {
				if (props.preset === lastPresetRef.current) return
				lastPresetRef.current = props.preset
				// 空 preset 是「重置」信号（新建创作/已开跑），交给下面 newCompose 那条路，这里不动。
				if (!props.preset || !Object.keys(props.preset).length) return
				setPreset(props.preset)
				setDraftId(props.preset.draftId || null)
				setPresetSeq((n) => n + 1)
				// 带新内容进来时，右侧预览也要一起清掉（2026-11-28 修）：
				// 之前只清了 draftId、重建了左栏，右栏还停在上一次的文章预览，
				// 用户看到的是「新素材填了左边、右边还是旧文章」，像没切换成功。
				setCurDraft({})
				setStage('')
				setWords(0)
				setPreview('')
				setPreviewText('')
				setLayoutStale(false)
				setWritingSince(0)
			}, [props.preset])
			const [stage, setStage] = React.useState('')
			const [words, setWords] = React.useState(0)
			const [curDraft, setCurDraft] = React.useState({})
			const [preview, setPreview] = React.useState('')
			const [layoutStale, setLayoutStale] = React.useState(false)
			// 预览同时存两份：html 给渲染，text 给「复制源码」。
			// 只存 html 的话没法复制 markdown，存两份最省事。
			const [previewText, setPreviewText] = React.useState('')
			const [previewBusy, setPreviewBusy] = React.useState(false)
			const [booting, setBooting] = React.useState(true)

			// 手动编辑态：拿到 draft.md 源码后切过去。
			// 只改源文件，不改 article.html —— 后者是 finalize 产物，改了会被覆盖。
			const [editing, setEditing] = React.useState(false)
			const [editText, setEditText] = React.useState('')
			const [editBusy, setEditBusy] = React.useState(false)
			const [editMsg, setEditMsg] = React.useState('')
			// 开始写作的时间戳（毫秒）。用于进度条估算「已经写了多久」。
			// 提交成功就设上，拿到正文就清掉。
			const [writingSince, setWritingSince] = React.useState(0)

			const activeDraft = React.useRef(null)
			const previewSequence = React.useRef(0)
			const [retrying, setRetrying] = React.useState(false)

			// ── 进入时：先看有没有「进行中」的稿 ──
			// 用户要求：进来要接着上次的活，不能每次都是空白页。
			// 「进行中」= status 不在 draftbox / published 里，按更新时间取最新一条。
			React.useEffect(() => {
				let alive = true
				;(async () => {
					// 带了 preset.draftId 就是明确要看那一篇，不用猜
					if (draftId) { setBooting(false); return }
					// 从外部「带新内容」进来：选题库【去创作】（带 topicId）或
					// 首页/对标账号页【去创作】（带 theme+materials，但没 draftId），
					// 这时候绝不能去恢复「上一次的草稿」——那会把新素材覆盖掉。
					// 2026-11-16 踩过（选题库）：点去创作，左栏显示上一篇旧稿。
					// 2026-11-28 又踩（对标文章）：writeFromBench 的 preset 只有
					// theme/materials，没有 topicId，被误当成「没带新内容」去恢复旧稿。
					const _p = props.preset || {}
					if (_p.topicId || (_p.theme && _p.materials)) { setBooting(false); return }
					// 用户上次点过「新建创作」→ 停在空白页，别自动接续
					let fresh = false
					let lastOpen = ''
					try {
						fresh = window.sessionStorage.getItem('wb-compose-fresh') === '1'
						lastOpen = window.sessionStorage.getItem('wb-compose-current') || ''
					} catch (e) { /* 忽略 */ }
					if (fresh) { setBooting(false); return }
					try {
						const r = await apiGet('/api/workbench/drafts')
						const list = (r.drafts || []).filter((x) =>
							x.status && x.status !== 'draftbox')
						if (!alive || !list.length) { setBooting(false); return }

						// ① 优先接「上次在创作台打开的那一篇」——用户切走前看的是它
						let one = lastOpen
							? list.find((x) => String(x.id) === String(lastOpen))
							: null
						// ② 没有记录才退回按更新时间挑
						if (!one) {
							list.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')))
							one = list[0]
						}
						if (!one) { setBooting(false); return }
						let cfg = {}
						try { cfg = JSON.parse(one.config_json || '{}') } catch (e) { cfg = {} }

						// 把草稿回填成 preset，左栏就能回显当时的配置
						setPreset({
							draftId: one.id,
							topicId: one.topic_id || null,
							title: one.title || '',
							theme: one.theme || one.title || '',
							materials: one.materials || '',
							thesis: one.viewpoint || '',
							requirement: one.requirement || '',
							genre: one.track || '',
							// 发布账号（2026-12-01 补）：这里原来漏了，导致
							// 「在创作台里直接打开历史文章」时发布账号显示「未指定」，
							// 而同一篇从「我的创作 → 编辑」进来却能正确回显 ——
							// 那条路走的是 onEdit，它早就带了 accountSlot。
							// 两个入口回填的是同一份草稿，字段必须对齐，漏一个就出这种
							// 「同一个东西两处显示不一样」的问题。
							accountSlot: one.account_slot ? String(one.account_slot) : '',
							skill: one.skill || '',
							config: cfg,
							status: one.status,
							word_count: one.word_count
						})
						setDraftId(one.id)
						setStage(one.status || '')
						setWords(one.word_count || 0)
						setCurDraft(one)
					} catch (e) { /* 读不到就当没有 */ }
					finally { if (alive) setBooting(false) }
				})()
				return () => { alive = false }
			}, [])

			// 记住「创作台当前打开的是哪一篇」。
			// 切走再回来时优先接它，而不是按时间猜 —— 猜会接错稿。
			React.useEffect(() => {
				try {
					if (draftId) window.sessionStorage.setItem('wb-compose-current', String(draftId))
					else window.sessionStorage.removeItem('wb-compose-current')
				} catch (e) { /* 忽略 */ }
			}, [draftId])

			// 1 秒 tick：写作中进度条要一直动，不能只有 3 秒轮询时才跳一下。
			// 只刷「重算时间」这一件事，不碰网络。
			const [, setTick] = React.useState(0)
			React.useEffect(() => {
				if (!writingSince) return
				const t = setInterval(() => setTick((n) => n + 1), 1000)
				return () => clearInterval(t)
			}, [writingSince])

			const pullPreview = async (id) => {
				if (!id || id !== activeDraft.current) return
				const sequence = ++previewSequence.current
				setPreviewBusy(true)
				try {
					// 接口返回的是 html（已渲染好，含正文图），不是 content。
					// 之前读 r.content 永远是空，所以预览一直白着。
					const r = await apiGet('/api/workbench/draft-content?id=' + id)
					if (id !== activeDraft.current || sequence !== previewSequence.current) return
					setPreview((r && (r.html || r.text)) || '')
					setLayoutStale(!!(r && (r.layoutStale || r.kind === 'markdown')))
					// text 是 markdown 源码，单独存一份给「复制源码」用
					setPreviewText((r && r.text) || '')
				} catch (e) { /* 还没落盘就空着 */ }
				finally { if (sequence === previewSequence.current && id === activeDraft.current) setPreviewBusy(false) }
			}

			React.useEffect(() => {
				if (!draftId) return
				activeDraft.current = draftId
				let timer
				// 轮询只该在「真的有事在跑」的时候开着（2026-11-28 修）。
				//
				// 原来是无条件 setTimeout(refresh, 3000) 自我续命 —— 只要创作台开着，
				// 每 3 秒必拉一次 /api/workbench/drafts 并 setState 重渲染。
				// 文章早就排版完了、用户只是在看稿，页面还在无限刷新，
				// 看起来就像卡在循环里（用户原话：「界面还一直在循环刷新状态」）。
				//
				// 现在按状态决定还续不续：
				//   进行中（queued/draft/polished/reviewed）→ 继续轮询，等 Agent 推进
				//   formatted 且正在配图（illustrating）→ 继续，等图回来
				//   其余（formatted/illustrated/draftbox/published）→ 停，已经落地了，
				//     再刷也不会变，只是白起进程 + 白闪屏
				const RUNNING = ['queued', 'draft', 'polished', 'reviewed']
				const refresh = async () => {
					const one = await pullDraft(draftId)
					if (activeDraft.current !== draftId) return
					const st = (one && one.status) || ''
					const stillRunning = RUNNING.indexOf(st) >= 0
						|| (st === 'formatted' && isIllustrating(one))
					if (stillRunning) timer = setTimeout(refresh, 3000)
				}
				refresh()
				return () => { activeDraft.current = null; clearTimeout(timer) }
			}, [draftId])

			// 新建创作：把所有状态打回初始值。
			// key 换掉是为了让 DraftConfig 的 useState 重新按空 preset 初始化 ——
			// 只清 preset 内容而不换 key，组件内部状态（技能、风格、字数）不会跟着重置。
			const [newSeq, setNewSeq] = React.useState(0)
			const newCompose = () => {
				// 记一下「用户主动要新建」，切走再回来时不要再自动接续。
				try {
					window.sessionStorage.setItem('wb-compose-fresh', '1')
					window.sessionStorage.removeItem('wb-compose-current')
				} catch (e) {}
				// 外层 composePreset 也要清：不清的话切走再回来，
				// props.preset 又把上一轮的选题塞回来（2026-11-16 踩过）。
				if (props.onResetPreset) props.onResetPreset()
				setPreset({})
				setDraftId(null)
				setStage('')
				setWords(0)
				setCurDraft({})
				setPreview('')
				setEditing(false)
				setEditText('')
				setEditMsg('')
				setPreviewText('')
				setLayoutStale(false)
				setWritingSince(0)
				setNewSeq((n) => n + 1)
			}

			const pullDraft = async (id) => {
				if (!id) return null
				try {
					const r = await apiGet('/api/workbench/drafts')
					const one = (r.drafts || []).find((x) => x.id === id)
					if (!one || id !== activeDraft.current) return null
					const w = one.word_count || 0
					const st = one.status || ''
					setStage(st)
					setWords(w)
					setCurDraft(one)
					// 有字数了说明 Agent 已经写出东西，停掉「已等 N 秒」计时
					if (w > 0) setWritingSince(0)
					if (one.path) await pullPreview(id)
					// 返回草稿本体：轮询那边要按 status 决定还续不续
					return one
				} catch (e) { return null }
			}


			const openEditor = async () => {
				if (!draftId) return
				setEditBusy(true); setEditMsg('')
				try {
					const r = await apiGet('/api/workbench/draft-content?id=' + draftId)
					// text 是 markdown 源码；html 是渲染产物。编辑用 text。
					setEditText((r && r.text) || '')
					setEditing(true)
				} catch (e) {
					setEditMsg('读取失败：' + String((e && e.message) || e))
				} finally { setEditBusy(false) }
			}

			// 保存：写 draft.md → 提示用户重跑排版
			// 不自动跑 finalize：那是 Agent 的活，前端只负责把字存对。
			const saveEditor = async () => {
				if (!draftId) return
				setEditBusy(true); setEditMsg('')
				try {
					const r = await apiPost('/api/workbench/draft-content', { id: draftId, text: editText })
					if (r && r.ok === false) throw new Error(r.error || '保存失败')
					setEditing(false)
					// 后端保存后会自动重排一次（finalize），所以这里直接刷新预览。
					// 重排失败也不影响正文：正文已存，只是预览还是旧的，说清楚就行。
					const rlErr = r && r.relayoutError
					setEditMsg(rlErr
						? '⚠️ 正文已保存（' + ((r.words) || 0) + ' 字），但自动排版失败：' + rlErr
							+ '　请查看排版错误后重试保存。'
						: '已保存并重新排版（' + ((r && r.words) || 0) + ' 字）。' + (r && r.backup ? '已备份保存前的正文。' : ''))
					await pullDraft(draftId)
				} catch (e) {
					setEditMsg('保存失败：' + String((e && e.message) || e))
				} finally { setEditBusy(false) }
			}

			const onStart = async (cfg) => {
				const r = await props.onStart(cfg)
				const nid = r && (r.id || r.draftId)
				// 已经开始写了，清掉 fresh 标记：下次进创作台要接续这篇，不是空白页
				try { window.sessionStorage.removeItem('wb-compose-fresh') } catch (e) {}
				if (nid) {
					setDraftId(nid)
					setPreview('')
					setWritingSince(r.started ? Date.now() : 0)
					setPreviewText('')
					setLayoutStale(false)
					setStage('queued')
					setWords(0)
					setCurDraft({})
				}
				return r
			}

			// 阶段标签直接用全局那份 DRAFT_LABEL，不再在本组件另立一套。
			//
			// 2026-11-28 修：这里原来自己定义了一份，其中 formatted 写成「排版中」，
			// 而全局 DRAFT_LABEL 写的是「已排版」——两套冲突。
			// 结果：文章排版完、status 已经是 formatted，界面却永远显示「排版中」，
			// 用户以为还在跑，一直等（实测踩过：稿子已排版好，标签仍停在「排版中」，
			// 配上页面刷新，看着就像卡在循环里）。
			// 状态名是「已完成某步」，「进行中」是另一回事（由 illustrating 这类临时态表达）。
			const STAGE_LABEL = DRAFT_LABEL
			// 配图中：按钮置灰 + 状态标签跟着变，避免连点重复投递
			const illustrating = stage === 'formatted' && isIllustrating(curDraft)
			const stageText = illustrating
				? '配图中'
				: (stage ? (STAGE_LABEL[stage] || stage) : '')
			const cur = stage ? DRAFT_STAGES.indexOf(stage) : -1

			// 目标字数：从 config_json 里取，取不到就不显示分母
			let targetWords = 0
			try {
				const c = JSON.parse(curDraft.config_json || '{}')
				targetWords = Number(c.words) || 0
			} catch (e) { targetWords = 0 }

			// 进度百分比。
			//
			// 2026-11-13 修：原来是「有字数按字数算，没字数按阶段算」，
			// 但写稿全程 word_count 是 NULL、status 停在 queued，
			// 于是永远落在 (0+1)/8 = 12.5% ≈ 13%，看着像卡住。
			//
			// 现在分三种：
			//   ① 有真实字数 → 按字数算（最准）
			//   ② 写作中（有 draftId、没正文）→ 按「已等待时间」估算，并封顶 95%
			//   ③ 其他 → 按阶段算
			const waiting = writingSince ? Math.floor((Date.now() - writingSince) / 1000) : 0
			// done 必须在 pct 之前声明：pct 的 IIFE 里用到了它。
			// 原来 done 写在 pct 后面，const 的暂时性死区会让整个组件崩（白屏）。
			const done = !!(preview && String(preview).trim())
			const pct = (() => {
				if (targetWords > 0 && words > 0) {
					return Math.max(2, Math.min(99, Math.round((words / targetWords) * 100)))
				}
				if (writingSince && !done) {
					// Agent 写一篇 1500-2000 字大约 3-8 分钟。
					// 用 300 秒做半程：到 300 秒约走到 60%，之后逼近 95% 但不到 100。
					const est = 95 * (1 - Math.exp(-waiting / 220))
					return Math.max(3, Math.min(95, Math.round(est)))
				}
				if (cur >= 0) return Math.round(((cur + 1) / DRAFT_STAGES.length) * 100)
				return 0
			})()


			// ── 三态之一：写作中的进度条（居中，一条） ──
			// 墨鱼走在填充条的**末端**：它是「正在推进到哪」的指示物，
			// 站在条外面跟着百分比移动，比再加一条纯色更直观。
			// 用绝对定位挂在 track 的右手边（left = pct%），不占条本身的布局。
			//
			// 尺寸 30 → 56：用户反馈 30px 看不清表情。56px 下眼睛和嘴都能辨认，
			// 也还不会把进度条显得又矮又挤（外框 paddingTop 同步加到 36）。
			const PROG_MOYU = 56
			// 按进度换表情：让「进行到哪」除了数字还有一层可读的反馈。
			// 分段不按阶段数均分，而是按**体感**：
			//   0–35   刚开工，专注盯着
			//   35–70  顺起来了，开心
			//   70–99  快好了，得意（星星眼）
			//   100    撒花
			const moodOf = (p, isDone) => {
				if (isDone) return 'cheer'
				if (p >= 70) return 'star'
				if (p >= 35) return 'happy'
				return 'focused'
			}
			const progressView = h('div', { style: C.progWrap },
				h('div', { style: C.progStage }, stageText || '准备中'),
				h('div', { style: C.progTrackWrap },
					h('div', { style: C.progTrack },
						h('div', { style: Object.assign({}, C.progFill, { width: pct + '%' }) })),
					// 墨鱼：跟着百分比走，回弹曲线让它像一路小跑过去
					h('span', {
						style: {
							position: 'absolute', top: '50%', left: pct + '%',
							transform: 'translate(-50%, -68%)',
							transition: 'left .5s cubic-bezier(.34,1.3,.64,1)',
							pointerEvents: 'none'
						}
					}, h(MoyuMascot, {
						size: PROG_MOYU,
						mood: moodOf(pct, done),
						dance: !done
					}))),
				h('div', { style: C.progMeta },
					pct + '%'
					+ (words > 0 ? '　·　已写 ' + words + ' 字' + (targetWords ? ' / ' + targetWords : '') : '')
					+ (stageText ? '　·　' + stageText : '')
					+ (writingSince ? '　·　已等 ' + Math.floor(waiting / 60) + ' 分 ' + (waiting % 60) + ' 秒' : '')
					+ (previewBusy ? '　·　读取正文中…' : '')),
				h('div', { style: C.progHint },
					'正文就绪后会自动显示。进度按已写字数或等待时间估算。'))

			// ── 后续操作 ──
			// 按当前阶段给按钮，不要把所有阶段的操作一次性摆出来——
			// 那样用户得自己判断「现在该点哪个」。
			const nextAction = DRAFT_ACTION[stage]
			const canAdvance = !!nextAction && !!props.onAdvance

			const actionBar = h('div', { style: C.previewBar },
				h('span', { style: C.previewTag }, '全文 ' + words + ' 字'),
				stage ? h('span', { style: C.stageChip }, stageText) : null,
				h('span', { style: { flex: '1 1 auto' } }),
				// 复制到公众号：走富文本剪贴板，粘进公众号编辑器直接带格式。
				// 和「全文」窗口里的那个按钮同一套实现，不另写一份。
				h('button', {
					type: 'button', style: C.mini,
					disabled: !preview,
					title: '复制带格式正文，可直接粘贴到公众号编辑器',
					onClick: () => {
						if (!preview) { if (props.onToast) props.onToast('正文还没加载'); return }
						copyRich(preview, previewText || '',
							(msg) => { if (props.onToast) props.onToast(msg || '已复制带格式正文，可直接粘贴到公众号编辑器') },
							(msg) => { if (props.onToast) props.onToast(msg) })
					}
				}, '复制到公众号'),
				// 复制源码：markdown 原文，粘到别处用
				h('button', {
					type: 'button', style: C.mini,
					disabled: !previewText,
					title: '复制 markdown 源码',
					onClick: () => {
						if (!previewText) { if (props.onToast) props.onToast('没有源码可复制'); return }
						copyText(previewText, () => { if (props.onToast) props.onToast('已复制 markdown 源码') })
					}
				}, '复制源码'),
				h('button', {
					type: 'button', style: C.mini,
					onClick: openEditor
				}, editBusy ? '读取中…' : '手动编辑'),
				h('button', {
					type: 'button', style: C.mini,
					onClick: () => pullPreview(draftId)
				}, previewBusy ? '刷新中…' : '刷新'),
				layoutStale ? h('span', null, '显示最新正文，排版待更新') : null,
				// 主操作：推进到下一阶段
				canAdvance ? h('button', {
					type: 'button', style: C.miniPri,
					onClick: () => props.onAdvance(curDraft)
				}, nextAction) : null,
				// 配图：只在 formatted 阶段出现，和创作库那边保持同一套规则。
				// 配图中要置灰：不然连点会重复投递，一次烧掉一组生图额度。
				stage === 'formatted' && props.onComposeImages ? h('button', {
					type: 'button', style: C.miniPri,
					disabled: illustrating,
					title: illustrating ? '正在配图，跑完会自动变成「已配图」' : '',
					onClick: () => {
						if (illustrating) return
						if (!window.confirm(
							'配图会生成封面 + 4-6 张正文图，用掉一次生图额度。\n\n' +
							'文章已经定稿了吗？改稿后再配一次要重新生成全部图片。'
						)) return
						props.onComposeImages(curDraft)
					}
				}, illustrating ? '配图中…' : '配图') : null,
				h('button', {
					type: 'button', style: C.mini,
					onClick: () => props.onOpenDraft && props.onOpenDraft(draftId)
				}, '去我的创作'))

			// ── 三态之二：写完了，直接看文章 ──
			const previewView = h('div', { style: C.previewWrap },
				actionBar,
				editMsg ? h('div', { style: C.editMsg, role: 'status' }, editMsg) : null,
				h('div', { style: C.preview, dangerouslySetInnerHTML: { __html: placeholderToBox(preview) } }))

			// ── 三态之零：空白页 ──
			const emptyView = h('div', { style: C.empty },
				h('div', { style: { fontSize: '14px', marginBottom: '8px' } }, '还没有开始写'),
				h('div', { style: C.hint }, '填完左侧，点【开始创作】。写的过程中这里会显示进度，写完直接出全文。'))

			// 编辑态：整个右栏换成文本框
			const editorView = h('div', { style: C.editorWrap },
				h('div', { style: C.previewBar },
					h('span', { style: C.previewTag }, '编辑 draft.md（源文件）'),
					h('span', { style: { flex: '1 1 auto' } }),
					h('button', {
						type: 'button', style: C.mini, disabled: editBusy,
						onClick: () => { setEditing(false); setEditMsg('') }
					}, '取消'),
					h('button', {
						type: 'button', style: C.miniPri, disabled: editBusy,
						onClick: saveEditor
					}, editBusy ? '保存中…' : '保存')),
				editMsg ? h('div', { style: C.editMsg }, editMsg) : null,
				h('textarea', {
					style: C.editorArea,
					value: editText,
					spellCheck: false,
					onChange: (e) => setEditText(e.target.value)
				}),
				h('div', { style: C.hint },
					'保存会更新正文并尝试重新排版。排版失败时仍可查看最新正文。'))

			const right = h('div', { style: C.right },
				h('div', { style: C.rightHead },
					h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', minWidth: 0 } },
						// 显示**文章标题**而不是「文章」两个字。
						// 「文章」是占位文字，看久了不知道这是哪一篇；
						// 而且用户在左边改主题时，右边标题栏应该能对上。
						// 标题取不到（还没写出来）就退回「生成进度」。
						h('div', {
							style: Object.assign({}, C.rightTitle, {
								overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap'
							}),
							title: done ? (curDraft.title || '文章') : '生成进度'
						}, done
							? (curDraft.title || '文章')
							: '生成进度'),
						done && draftId ? h('span', { style: C.stageChip }, stageText) : null),
					// 新建创作：清空左右两侧，回到「填表 → 开始创作」的起点。
					// 有了它，不挂选题也能手工写一篇。
					h('button', {
						type: 'button', style: C.mini,
						onClick: () => {
							if (draftId || preset.theme) {
								if (!window.confirm('会清空左侧所有字段和右侧预览，开始一篇新的。\n\n当前这篇的稿子不会丢，还在「我的创作」里。确认？')) return
							}
							newCompose()
						}
					}, '＋ 新建创作')),
				editing
					? h('div', { style: C.rightBody }, editorView)
					: h('div', { style: C.rightBody },
						booting
							? h('div', { style: C.empty }, h('div', { style: C.hint }, '读取中…'))
							: !draftId ? emptyView
								: done ? previewView : stage === 'queued' && !writingSince ? h('div', { style: C.empty },
									h('div', { style: C.hint }, '草稿已建，尚未收到写作进度。'),
									h('button', { type: 'button', style: C.miniPri, disabled: retrying || !curDraft.id,
										onClick: async () => {
											setRetrying(true)
											try { if (await props.onAdvance(curDraft)) setWritingSince(Date.now()) }
											finally { setRetrying(false) }
										} }, retrying ? '提交中…' : '启动这篇草稿')) : progressView))

			const left = h('div', { style: C.left },
				h(DraftConfig, {
					// key 变化时重建：从「空白」切到「回显某篇稿」时，
					// DraftConfig 内部的 useState 初始值才会重算。
					// newSeq：手动新建时重置；presetSeq：外部带新选题进来时重建。
					// 少任何一个都会出现「状态没跟着重置」——一个管清空，一个管换稿。
					key: 'cfg-' + (preset.draftId || 'new') + '-' + newSeq + '-' + presetSeq,
					preset: preset,
					inline: true,
					onStart: onStart,
					onClose: () => { if (props.onCloseCompose) props.onCloseCompose() },
					onToast: props.onToast,
				}))

			return h('div', { style: C.page }, left, right)
		}

		function StyleLibrary(props) {
			const onToast = props.onToast || (() => {})
			const [tab, setTab] = React.useState('系统')
			const [q, setQ] = React.useState('')
			const [styles, setStyles] = React.useState([])
			const [loading, setLoading] = React.useState(true)
			const [err, setErr] = React.useState('')
			const [editing, setEditing] = React.useState(null)   // null | {} 新建 | 风格对象 编辑
			const [preview, setPreview] = React.useState(null)
   // 展开看指标与样本

			const KIND = { 个人: 'personal', 系统: 'system' }

			const reload = React.useCallback(async () => {
				try {
					const data = await apiGet('/api/workbench/styles?kind=' + KIND[tab])
					setStyles(data.styles || [])
					setErr('')
				} catch (e) {
					setErr(String((e && e.message) || e))
				} finally {
					setLoading(false)
				}
			}, [tab])

			React.useEffect(() => { setLoading(true); reload() }, [reload])

		 const list = styles.filter((s) => {
				if (!q.trim()) return true
				const hay = (s.name + ' ' + (s.desc || '') + ' ' + (s.track || '')).toLowerCase()
				return hay.includes(q.trim().toLowerCase())
			})

			const vote = async (s, up) => {
				try {
					await apiPost('/api/workbench/styles', { action: 'vote', code: s.code, up })
					reload()
				} catch (e) { onToast('投票失败：' + ((e && e.message) || e)) }
			}

			const remove = async (s) => {
				if (!window.confirm('归档风格「' + s.name + '」？归档后不再出现在列表里，已有草稿不受影响。')) return
				try {
					await apiPost('/api/workbench/styles', { action: 'delete', code: s.code })
					onToast('已归档')
					reload()
				} catch (e) { onToast('归档失败：' + ((e && e.message) || e)) }
			}

			const D = {
				headRow: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' },
				tabWrap: { display: 'flex', gap: '2px', padding: '3px', borderRadius: '999px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)' },
				tabOn: { padding: '4px 14px', borderRadius: '999px', border: 0, cursor: 'pointer', font: 'inherit', fontSize: '12.5px', fontWeight: 600, background: 'var(--dsw-alias-label-primary)', color: 'var(--dsw-alias-bg-layer-1)' },
				tabOff: { padding: '4px 14px', borderRadius: '999px', border: 0, cursor: 'pointer', font: 'inherit', fontSize: '12.5px', background: 'transparent', color: 'var(--dsw-alias-label-secondary)' },
				search: { marginLeft: 'auto', width: '260px', boxSizing: 'border-box', padding: '7px 12px', borderRadius: '9px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', background: 'var(--dsw-alias-bg-layer-1)', color: 'inherit', font: 'inherit', outline: 'none' },
				grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: '14px', marginTop: '14px', background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 5%, transparent)', borderRadius: '14px', padding: '14px' },
				card: { position: 'relative', textAlign: 'left', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', borderRadius: '14px', padding: '16px', background: 'var(--dsw-alias-bg-layer-1)', color: 'inherit', font: 'inherit', display: 'flex', flexDirection: 'column', gap: '10px', minHeight: '176px' },
				newCard: { textAlign: 'center', border: '1px dashed color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', borderRadius: '14px', padding: '20px 16px', background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 3%, transparent)', color: 'inherit', font: 'inherit', cursor: 'pointer', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '8px', minHeight: '176px' },
				plus: { width: '46px', height: '46px', borderRadius: '999px', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '22px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)', border: '2px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)' },
				dot: { width: '9px', height: '9px', borderRadius: '999px', background: '#6fae2f', display: 'inline-block', flex: '0 0 auto' },
				name: { fontSize: '17px', fontWeight: 700, letterSpacing: '-0.01em' },
				badge: { fontSize: '10.5px', padding: '1px 7px', borderRadius: '999px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap' },
				desc: { fontSize: '12.5px', lineHeight: '1.6', color: 'var(--dsw-alias-label-secondary)', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden', minHeight: '40px' },
				foot: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: 'auto', paddingTop: '10px', borderTop: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)' },
				iconBtn: { border: 0, background: 'transparent', cursor: 'pointer', font: 'inherit', fontSize: '15px', padding: '2px 4px', color: 'var(--dsw-alias-label-secondary)', borderRadius: '6px' },
				ver: { fontSize: '10.5px', padding: '1px 7px', borderRadius: '999px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', color: 'var(--dsw-alias-label-secondary)' },
				empty: { padding: '40px 0', textAlign: 'center', color: 'var(--dsw-alias-label-secondary)', fontSize: '12.5px' }
			}

			// 展开面板：直接把那份 Markdown 原样显示出来。
			// 不做 Markdown 渲染是**故意的**——用户要看到的就是「将来喂给模型的那段原文」，
			// 渲染成富文本反而看不出它的实际边界和格式。
			const detail = (s) => {
				const body = s.body_md || ''
				return h('div', { style: { marginTop: '4px', borderTop: '1px dashed color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', paddingTop: '8px' } },
					h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px' } },
						h('span', { style: { fontSize: '11px', fontWeight: 700, color: 'var(--dsw-alias-label-secondary)' } },
							'风格提示词 ' + body.length + ' 字符'),
						h('button', {
							type: 'button', style: Object.assign({}, S.mini, { marginLeft: 'auto' }),
							onClick: () => copyText(body, () => onToast('已复制到剪贴板'))
						}, '复制')),
					body
						? h('pre', {
							style: {
								margin: 0, padding: '10px 12px', borderRadius: '8px', maxHeight: '320px', overflowY: 'auto',
								whiteSpace: 'pre-wrap', wordBreak: 'break-word',
								fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '11.5px', lineHeight: '1.7',
								background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent)'
							}
						}, body)
						: h('div', { style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)' } }, '（还没有正文，点「编辑」填一份）'))
			}

			const card = (s) => h('div', { key: s.code, style: D.card },
				h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
					h('span', { style: D.dot }),
					h('span', { style: D.name }, s.name),
					s.kind === 'system' ? h('span', { style: D.badge }, '内置') : null,
					s.used_count > 0 ? h('span', { style: D.badge }, '用过 ' + s.used_count + ' 次') : null,
					h('span', { style: Object.assign({}, D.ver, { marginLeft: 'auto' }) }, 'v' + (s.version || 1))),
				h('div', { style: D.desc }, s.desc || '暂无描述'),
				s.track ? h('div', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' } }, '适用：' + s.track) : null,
				h('div', { style: D.foot },
					h('button', { type: 'button', style: D.iconBtn, title: '有用', onClick: () => vote(s, true) }, '👍' + (s.upvotes || '')),
					h('button', { type: 'button', style: D.iconBtn, title: '没用', onClick: () => vote(s, false) }, '👎' + (s.downvotes || '')),
					h('button', {
						type: 'button', style: Object.assign({}, S.mini, { marginLeft: 'auto' }),
						onClick: () => setPreview(preview === s.code ? null : s.code)
					}, preview === s.code ? '收起' : '指标'),
					h('button', { type: 'button', style: S.mini, onClick: () => setEditing(s) }, '编辑'),
					s.kind === 'personal' ? h('button', {
						type: 'button', style: Object.assign({}, S.mini, { color: '#b42318' }),
						onClick: () => remove(s)
					}, '归档') : null),
				preview === s.code ? detail(s) : null)

			return h('div', { style: { display: 'flex', flexDirection: 'column', minHeight: 0, flex: '1 1 auto', position: 'relative' } },
				h('div', { style: S.head },
					h('div', { style: D.headRow },
						h('h1', { style: S.h1 }, '文字风格库'),
						h('div', { style: D.tabWrap },
							['个人', '系统'].map((t) => h('button', {
								key: t, type: 'button', style: tab === t ? D.tabOn : D.tabOff,
								onClick: () => { setTab(t); setPreview(null) }
							}, t))),
						h('input', {
							style: D.search, value: q, placeholder: '搜索风格…',
							onChange: (ev) => setQ(ev.target.value)
						})),
					h('p', { style: S.sub },
						'同一写作技能下的语气变体。风格是一组可测量指标 + 禁用项，不是形容词——写完能机器验收。' +
						'　当前 ' + list.length + ' 个')),

				h('div', { style: S.body },
					err ? h('div', { style: S.err }, err) : null,
					loading ? h('div', { style: D.empty }, '正在读取…')
						: h('div', { style: D.grid },
							tab === '个人' ? h('button', {
								type: 'button', style: D.newCard, onClick: () => setEditing({})
							},
								h('div', { style: D.plus }, '+'),
								h('div', { style: { fontSize: '16px', fontWeight: 700 } }, '创建新风格'),
								h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', lineHeight: '1.6' } },
									'定一组指标与禁用项，让稿子的语气可验收')) : null,
							list.map(card))),

				editing ? h(StyleEditor, {
					style: editing, onClose: () => setEditing(null),
					onSaved: (msg) => { onToast(msg); setEditing(null); reload() }
				}) : null)
		}

		// ── 风格编辑：一个大 Markdown 编辑框 ─────────────────────────
		// 为什么不拆成「画像/词库/范文/指标」四段表单（2026-11-05 改）：
		//   风格提示词的最终消费者是写作模型，它读的就是一段文本。
		//   拆成字段存、用的时候再拼回去，中间每一步都可能丢信息，
		//   而且用户看不见整体、也没法一键复制走。
		//   一份提示词从 5 行到 50 行都可能，表单会逼人按格子填。
		const STYLE_TEMPLATE = [
			'## 人格定位',
			'',
			'这是什么样的人，用什么姿态写，和读者什么关系。',
			'',
			'## 语言特征',
			'',
			'- **句式节奏**：句子长短，平均多少字，有没有标志性句式',
			'- **用词倾向**：口语/书面/网络用语的比例，个人高频词',
			'- **标点习惯**：省略号、感叹号、问号怎么用，有没有非常规用法',
			'- **情绪表达**：情绪怎么传递，克制还是外放',
			'',
			'## 口语词组库',
			'',
			'> 必须从原文逐字提取，禁止编造或归纳改写。某类没有就留空，不要凑数。',
			'',
			'- **转场过渡**：',
			'- **表达判断**：',
			'- **承认自嘲**：',
			'- **情绪表达**：',
			'- **拉近读者**：',
			'',
			'## 写法特征',
			'',
			'- **开篇方式**：怎么起第一句',
			'- **论述推进**：怎么展开，有没有一轮比一轮更强',
			'- **知识引入**：随手嵌入叙事，还是停下来专门讲',
			'- **论述打破**：中间是否跑题、自嘲、吐槽来打断节奏',
			'- **收束方式**：升华，还是戛然而止',
			'',
			'## 禁忌清单',
			'',
			'这个风格绝对不会怎么写。比禁用词宽——是写法层面的禁令。',
			'',
			'- ',
			'',
			'## 可测量指标',
			'',
			'这一节是**能机器验收**的部分，写完拿它跑一遍，越界就报。',
			'',
			'| 指标 | 区间 | 说明 |',
			'|---|---|---|',
			'| 平均句长 | 16-22 | 最灵敏的一个数 |',
			'| 段落句数 | 2-4 | 超过 5 句就拆 |',
			'| 第二人称密度 | 8-15 /千字 | 低于 8 就变资讯稿 |',
			'',
			'## 范文摘录',
			'',
			'> 从原文逐字摘录，不可改写。这段会作为 few-shot 锚点——比十条指标都管用。',
			'',
			''
		].join('\n')

		function StyleEditor(props) {
			const s = props.style || {}
			const isNew = !s.code
			const [f, setF] = React.useState({
				name: s.name || '', desc: s.desc || '', track: s.track || '',
				bodyMd: s.body_md || STYLE_TEMPLATE,
				busy: false, err: '', preview: false
			})
			const set = (k, v) => setF((p) => Object.assign({}, p, { [k]: v }))

			const save = async () => {
				if (!f.name.trim()) { set('err', '风格名必填'); return }
				if (!f.bodyMd.trim()) { set('err', '风格正文不能为空'); return }
				set('busy', true); set('err', '')
				try {
					const r = await apiPost('/api/workbench/styles', {
						code: s.code, name: f.name.trim(), kind: s.kind || 'personal',
						desc: f.desc.trim(), track: f.track.trim(),
						bodyMd: f.bodyMd,
						source: s.source || { type: 'manual' }
					})
					if (!r.ok) throw new Error(r.error || '保存失败')
					props.onSaved((isNew ? '已创建 ' : '已更新 ') + (r.code || s.code))
				} catch (e) {
					set('err', String((e && e.message) || e)); set('busy', false)
				}
			}

			const L = { fontSize: '11.5px', fontWeight: 650, marginBottom: '4px', color: 'var(--dsw-alias-label-secondary)' }
			const area = { width: '100%', boxSizing: 'border-box', padding: '8px 10px', borderRadius: '8px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', background: 'var(--dsw-alias-bg-layer-2, transparent)', color: 'inherit', font: 'inherit', outline: 'none' }
			const mono = Object.assign({}, area, { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '12px', lineHeight: '1.7' })

			const bodyPane = f.preview
				? h('pre', {
					style: Object.assign({}, mono, {
						minHeight: '360px', maxHeight: '46vh', overflowY: 'auto', whiteSpace: 'pre-wrap',
						margin: 0, background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent)'
					})
				}, f.bodyMd)
				: h('textarea', {
					style: Object.assign({}, mono, { minHeight: '360px', maxHeight: '46vh', resize: 'vertical' }),
					value: f.bodyMd, onChange: (e) => set('bodyMd', e.target.value),
					spellCheck: false
				})

			return h('div', {
				style: {
					position: 'fixed', inset: 0, background: 'rgba(0,0,0,.38)', zIndex: 9999,
					display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '22px'
				},
				onClick: (ev) => { if (ev.target === ev.currentTarget) props.onClose() }
			},
				h('div', { style: { background: 'var(--dsw-alias-bg-layer-1)', borderRadius: '14px', width: '860px', maxWidth: '96%', maxHeight: '92vh', display: 'flex', flexDirection: 'column', boxShadow: '0 24px 70px rgba(0,0,0,.42)' } },
					h('div', { style: { padding: '16px 18px 12px', borderBottom: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)' } },
						h('h2', { style: { margin: '0 0 10px', fontSize: '16px', fontWeight: 700 } }, isNew ? '创建新风格' : '编辑风格 ' + s.code),
						h('div', { style: { display: 'flex', gap: '8px', marginBottom: '8px', flexWrap: 'wrap' } },
							h('input', { style: Object.assign({}, area, { flex: '1 1 240px' }), value: f.name, onChange: (e) => set('name', e.target.value), placeholder: '风格名 *，如：墨鱼风格 · 说人话体' }),
							h('input', { style: Object.assign({}, area, { width: '130px' }), value: f.track, onChange: (e) => set('track', e.target.value), placeholder: '适用赛道' })),
						h('input', { style: area, value: f.desc, onChange: (e) => set('desc', e.target.value), placeholder: '一句话说明（卡片副标题）' })),
					h('div', { style: { flex: '1 1 auto', overflowY: 'auto', padding: '12px 18px' } },
						h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px' } },
							h('div', { style: Object.assign({}, L, { margin: 0 }) }, '风格提示词（Markdown）'),
							h('span', { style: { fontSize: '10.5px', color: 'var(--dsw-alias-label-secondary)' } },
								'这一整段就是最终写给模型的东西，可以直接复制走'),
							h('button', {
								type: 'button', style: Object.assign({}, S.mini, { marginLeft: 'auto' }),
								onClick: () => set('preview', !f.preview)
							}, f.preview ? '编辑' : '预览'),
							h('button', {
								type: 'button', style: S.mini,
								onClick: () => { set('bodyMd', STYLE_TEMPLATE); }
							}, '载入模板'),
							h('button', {
								type: 'button', style: S.mini,
								onClick: () => copyText(f.bodyMd, () => props.onSaved('已复制到剪贴板'))
							}, '复制')),
						bodyPane,
						h('div', { style: { fontSize: '10.5px', color: 'var(--dsw-alias-label-secondary)', marginTop: '6px' } },
							f.bodyMd.length + ' 字符 · ' + f.bodyMd.split('\n').length + ' 行'),
						f.err ? h('div', { style: S.err }, f.err) : null),
					h('div', { style: { padding: '12px 18px', borderTop: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', display: 'flex', justifyContent: 'flex-end', gap: '8px' } },
						h('button', { type: 'button', style: S.mini, onClick: props.onClose }, '取消'),
						h('button', {
							type: 'button', style: Object.assign({}, S.mini, { fontWeight: 650 }),
							disabled: f.busy, onClick: save
						}, f.busy ? '保存中…' : (isNew ? '创建' : '保存')))))
		}

		function retitleCandidates(row) {
			return row && Array.isArray(row.retitle) ? row.retitle : []
		}

		/**
		 * 把还没配图的 `<img src="placeholder">` 换成占位框。
		 *
		 * 为什么要在前端做：`finalize.py` 在「图位已插、图还没生成」时会保留
		 * `src="placeholder"`（这是它的正常行为，不是 bug）。但浏览器拿到这种 src
		 * 会显示一个**破图图标**，看着像坏了，其实只是还没配图。
		 *
		 * 换成带 alt 文字的虚线框，用户一眼就知道「这里等着放图」，而且能读到
		 * 这一格本来要画什么（alt 就是画面描述）。
		 */
		function placeholderToBox(html) {
			const s = String(html || '')
			if (s.indexOf('src="placeholder"') < 0) return s
			return s.replace(/<img([^>]*?)src="placeholder"([^>]*?)>/g, (mm, a, b) => {
				// alt 里就是这一格的画面描述，取出来显示
				const m = /alt="([^"]*)"/.exec(a + b)
				const desc = m ? m[1] : ''
				return '<div class="wb-ph-box">🖼 待配图' +
					(desc ? '：' + desc : '') + '</div>'
			})
		}

		function DraftLibrary(props) {
			const drafts = props.drafts || []
			const sel = props.sel
			// ── 分页（2026-11-27 加）──
			// 和选题库一样：此前 tbody 里 drafts.map 一次铺全部。
			// 每行还带封面缩略图，几百行会同时发几百个图片请求，首屏明显拖慢。
			const [page, setPage] = React.useState(0)
			const PAGE_SIZE = 30
			const pageRows = drafts.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE)
			const pageCount = Math.max(1, Math.ceil(drafts.length / PAGE_SIZE))
			const gotoPage = (n) => setPage(Math.min(Math.max(0, n), pageCount - 1))
			// 入草稿箱选号弹窗的开关由外层（AppView）持有，这里只管渲染。
			// 为什么不在组件内部自己持有一份 state：投递要用 ctx.remote 和 pending，
			// 那些都在外层作用域，弹窗点确定以后得回调出去，两套 state 反而更绕。
			const publishBox = props.publishBox || null
			const setPublishBox = props.setPublishBox || function () {}
			// 排版面板（2026-12-09 加）。
			// **必须在这里取出来**：模板里用了 typesetBox / setTypesetBox，
			// 不声明就是 ReferenceError，整个「我的创作」白屏。
			// 上一版漏了这两行，点进去直接白屏 —— 记在这里免得再犯。
			const typesetBox = props.typesetBox || null
			const setTypesetBox = props.setTypesetBox || function () {}
			const pendingPublish = !!(props.pending || {}).publish
			// 投递动作本身在 AppView（要用 ctx.remote / pending / flash），
			// 这里只用它的引用。**必须声明**：弹窗里那句 onClick 直接调它，
			// 少了这一行渲染弹窗时就抛 ReferenceError，整个面板白屏（2026-11-21 踩过）。
			const publishDraft = props.onSubmitPublish || function () {}
			// Esc 关闭这篇的详情抽屉。抽屉靠右侧贴边，标题栏的关闭键在同一个角落，
			// 加上这条之后，即使鼠标被抽屉盖住也有键盘出口。
			React.useEffect(() => {
				if (!sel) return undefined
				const onKey = (e) => { if (e.key === 'Escape') props.onOpen(null) }
				window.addEventListener('keydown', onKey)
				return () => window.removeEventListener('keydown', onKey)
			}, [sel])

			// ── 详情面板的定位方式（2026-11-21 第三次修）─────────────────────
			// 前两版都用「浮层」：fixed 贴视口、absolute 贴内容区盒子。
			// 两次实测都被否掉：
			//   fixed  → 桌面窗口靠 --dsh-windows-titlebar-height 让开顶栏，
			//            但 Web 界面里宿主没这个变量，回落 0px，抽屉糊住宿主的关闭键；
			//   absolute → 竖向对了，横向仍跟着祖先盒子走。内容区这张表比视口宽时，
			//            right:0 落在视口右缘之外，抽屉右缘连同右上角的 ✕ 一起被裁。
			// 结论：**别浮了**。详情改成内容区里的第二列，与列表并排（见 return 里的两列），
			// 上沿就是内容区顶部那条分隔线，右缘就是内容区右缘，
			// 全程由普通 flex 布局算出来 —— 不用量视口、不受祖先溢出/transform 影响。
			// 前端刚点的那个 draft（props.pendingId）：只有它能确定「正在跑」
			const runningId = props.runningId || null
			const waiting = drafts.filter((d) => d.status === 'queued')
			const D = {
				// ── 卡片式列表（2026-12-10 换）──
				//
				// 原来是 13 列的表格：一行横向滚很远、封面只有 76px、
				// 没有摘要、一屏只看到 3 行。换成卡片后一屏 5-6 张。
				//
				// 网格用 auto-fill + minmax：窗口宽就多排一列，窄了就少排，
				// 不需要手写断点。
				cardGrid: {
					display: 'grid', gap: '16px',
					gridTemplateColumns: 'repeat(auto-fill, minmax(268px, 1fr))',
					alignItems: 'stretch'
				},
				card: {
					display: 'flex', flexDirection: 'column', height: '100%',
					background: 'var(--dsw-alias-bg-layer-1)',
					border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 12%, transparent)',
					borderRadius: '13px', overflow: 'hidden', cursor: 'pointer',
					transition: 'box-shadow .18s, transform .18s, border-color .18s'
				},
				// 封面区：16:9，所有卡片等比，网格才能对齐
				coverWrap: { position: 'relative', width: '100%', aspectRatio: '16 / 9', overflow: 'hidden' },
				coverImg: { width: '100%', height: '100%', objectFit: 'cover', display: 'block' },
				// 默认封面（无图时）：渐变色 + 图标
				noCover: {
					width: '100%', height: '100%',
					display: 'flex', flexDirection: 'column',
					alignItems: 'center', justifyContent: 'center', gap: '7px',
					color: 'rgba(0,0,0,.32)'
				},
				// 6 个渐变色，按 id 取模 —— 同一篇永远是同一色，不会刷新就变
				nc1: { background: 'linear-gradient(135deg,#dcd6f7,#c7bfee)' },
				nc2: { background: 'linear-gradient(135deg,#d7e8e0,#bcd9cc)' },
				nc3: { background: 'linear-gradient(135deg,#f5e0d3,#edd0bd)' },
				nc4: { background: 'linear-gradient(135deg,#dbe4f0,#c2d2e6)' },
				nc5: { background: 'linear-gradient(135deg,#eee2ef,#ddcbe0)' },
				nc6: { background: 'linear-gradient(135deg,#e9ead9,#d6d8bd)' },
				noCoverGlyph: { display: 'flex', opacity: .34 },
				noCoverHint: {
					fontSize: '11px', padding: '2px 9px', borderRadius: '999px',
					background: 'rgba(255,255,255,.62)', color: 'rgba(0,0,0,.45)'
				},
				badgeTag: {
					position: 'absolute', top: '8px', left: '8px', zIndex: 2,
					padding: '2px 8px', borderRadius: '999px', fontSize: '10.5px', fontWeight: 600,
					background: 'rgba(255,255,255,.9)', color: 'rgba(0,0,0,.55)'
				},
				statusBadge: {
					position: 'absolute', top: '8px', right: '8px', zIndex: 2,
					padding: '2px 8px', borderRadius: '999px', fontSize: '10.5px', fontWeight: 600
				},
				'sb-ok': { background: 'rgba(232,246,236,.95)', color: '#1a7f37' },
				'sb-done': { background: 'rgba(226,238,250,.95)', color: '#0b5aa8' },
				'sb-draft': { background: 'rgba(253,243,229,.95)', color: '#b54708' },
				'sb-queued': { background: 'rgba(240,240,240,.95)', color: '#666' },
				cardBody: {
					padding: '11px 13px 10px', display: 'flex', flexDirection: 'column',
					gap: '6px', flex: '1 1 auto'
				},
				cardTitle: {
					fontSize: '13.5px', fontWeight: 700, lineHeight: 1.5,
					color: 'var(--dsw-alias-label-primary)',
					display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical',
					overflow: 'hidden', minHeight: '40px'
				},
				cardExcerpt: {
					fontSize: '11.5px', lineHeight: 1.55,
					color: 'var(--dsw-alias-label-secondary)',
					display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical',
					overflow: 'hidden'
				},
				warnRow: {
					display: 'flex', alignItems: 'center', gap: '4px',
					padding: '4px 8px', borderRadius: '6px', cursor: 'pointer',
					background: 'color-mix(in srgb, #b54708 9%, transparent)',
					color: '#9a6b06', fontSize: '10.5px'
				},
				metaRow: {
					display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap',
					fontSize: '10.5px', color: 'var(--dsw-alias-label-secondary)',
					marginTop: 'auto', paddingTop: '2px'
				},
				tagChip: {
					padding: '1px 7px', borderRadius: '5px', fontSize: '10px',
					background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent)',
					color: 'var(--dsw-alias-label-secondary)'
				},
				metaDot: {
					width: '2px', height: '2px', borderRadius: '50%',
					background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 26%, transparent)'
				},
				cardActions: {
					display: 'flex', alignItems: 'center', gap: '2px',
					padding: '7px 8px', marginTop: 'auto',
					borderTop: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 9%, transparent)'
				},
				actSep: {
					width: '1px', height: '16px', margin: '0 2px', flex: '0 0 auto',
					background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 13%, transparent)'
				},
				row: { border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', borderRadius: '10px', padding: '12px', marginTop: '10px' },
				k: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', marginBottom: '4px' },
				v: { fontSize: '12.5px', lineHeight: '1.75' },
				thumb: { width: '40px', height: '30px', borderRadius: '5px', border: '1px dashed var(--dsw-alias-border-l1)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '10px', color: 'var(--dsw-alias-label-secondary)' },
				// 封面缩略图：封面是 2.35:1，按这个比例裁，不变形。
				// 必须放在**这个组件的** D 里——ViralLibrary 有自己的 D，
				// 放错地方会让 style=undefined，img 按浏览器默认尺寸撑满整行。
				thumbImg: {
					width: '112px', height: '48px', objectFit: 'cover',
					borderRadius: '5px', display: 'block',
					boxShadow: '0 1px 3px rgba(0,0,0,.14)',
					cursor: 'zoom-in',
					background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent)'
				},
				thumbEmpty: {
					width: '112px', height: '48px', borderRadius: '5px',
					border: '1px dashed var(--dsw-alias-border-l1)',
					display: 'flex', alignItems: 'center', justifyContent: 'center',
					fontSize: '11px', color: 'var(--dsw-alias-label-secondary)'
				}
			}
			const stageChip = (st) => h('span', { style: S.tag }, DRAFT_LABEL[st] || st)

			// ── 创作进度 ────────────────────────────────────────────────
			// 为什么不用 status 当唯一依据：status 只在阶段切换那一刻变，
			// Agent 正在跑的时候它一动不动。真正的「进行中」信号有两个：
			//   ① props.runningId —— 前端刚点了推进，正在等 Agent
			//   ② started_at 距今 < STALE_MS —— 说明这一阶段刚被推进过，可能还在跑
			// 两者都拿不到时才退化成「静态显示当前阶段」。
			const STALE_MS = 10 * 60 * 1000      // 10 分钟内有 actions 视为可能还在跑
			const isRunning = (r, live) => {
				if (live) return true
				if (!r.started_at) return false
				const t = Date.parse(String(r.started_at).replace(' ', 'T'))
				return Number.isFinite(t) && Date.now() - t < STALE_MS
			}
			// 超过 30 分钟没动静，提示可能卡住（不报警，只给个视觉提示）
			//
			// 2026-11-08 修：原来没排除 queued，导致刚建的草稿全被标成「疑似卡住」。
			// queued = 还没开始写，它本来就不在跑，不存在「卡住」这个概念。
			// 同理 draftbox/published 是终态，也不该有卡住提示。
			const isStale = (r) => {
				if (r.status === 'queued') return false
				// formatted 之后本来就是等人来点「配图 / 入草稿箱」，没有流水线在跑，
				// 标成「疑似卡住」只会让人以为出事（截图里整列都是这个提示）。
				// 真正的卡住仍由有 next 阶段的中间态来体现。
				if (r.status === 'formatted' || r.status === 'draftbox') return false
				if (!r.started_at) return false
				const t = Date.parse(String(r.started_at).replace(' ', 'T'))
				return Number.isFinite(t) && Date.now() - t > 30 * 60 * 1000
			}
			const RUN_TEXT = {
				queued: '正在写初稿', draft: '正在打磨', polished: '正在审稿',
				reviewed: '正在排版', formatted: '正在生成配图',
				illustrated: '正在入草稿箱', draftbox: '已入草稿箱'
			}

			const stageProgress = (r, live, stale) => {
				const cur = DRAFT_STAGES.indexOf(r.status)
				const running = isRunning(r, live)
				const done = r.status === 'draftbox'
				// 墨鱼站在当前阶段块上方时左移半个身体宽度，让它的中心对准块中心
				// 26 → 34：和创作台一样，小尺寸下表情看不清。
				// 这一列宽度有限，34 是不压到相邻阶段块的上限。
				const WALKER_W = 34
				const SEG_W = 12, CUR_W = 18, GAP = 3
				let segLeft = 0
				for (let i = 0; i < cur; i++) segLeft += SEG_W + GAP
				const walkerLeft = segLeft + CUR_W / 2 - WALKER_W / 2
				// 阶段进度换算成百分比，用同一套表情规则（见创作台的 moodOf）
				const stagePct = cur >= 0 ? Math.round(((cur + 1) / DRAFT_STAGES.length) * 100) : 0
				const stageMood = stale ? 'sleep'
					: done ? 'cheer'
						: stagePct >= 70 ? 'star'
							: stagePct >= 35 ? 'happy' : 'focused'
				return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '5px' } },
					// 步骤条 + 站在当前阶段上的墨鱼
					h('div', {
						style: { position: 'relative', display: 'flex', alignItems: 'center', gap: GAP + 'px', minHeight: '34px', paddingTop: '26px' },
						title: DRAFT_STAGES.map((s, i) => (i <= cur ? '✓ ' : '· ') + DRAFT_LABEL[s]).join('\n')
					},
						// 墨鱼：只在「进行中」时跳舞，其余状态安静站着。
						// 全都动起来就分不出哪篇在跑了 —— 动 = 有任务在推进。
						cur >= 0
							? h('span', {
								style: {
									position: 'absolute', bottom: '9px', left: walkerLeft + 'px',
									width: WALKER_W + 'px', height: WALKER_W + 'px',
									// 换阶段时滑过去，带一点回弹
									transition: 'left .38s cubic-bezier(.34,1.3,.64,1)'
								}
							}, h(MoyuMascot, {
								size: WALKER_W,
								mood: stageMood,
								dance: running && !stale && !done,
								stale: !!stale
							}))
							: null,
						DRAFT_STAGES.map((st, i) => {
							const passed = i < cur
							const current = i === cur
							return h('span', {
								key: st,
								style: {
									width: current ? CUR_W + 'px' : SEG_W + 'px',
									height: '6px',
									borderRadius: '3px',
									flex: '0 0 auto',
									background: passed ? 'var(--dsw-alias-label-primary)'
										: current ? (stale ? '#b54708' : 'var(--dsw-alias-label-primary)')
											: 'color-mix(in srgb, var(--dsw-alias-label-primary) 16%, transparent)',
									opacity: current && running && !stale ? 0.55 : 1,
									// 正在跑：用 CSS 动画呼吸。stale 时不呼吸，避免误以为还活着
									animation: current && running && !stale ? 'dswWbPulse 1.1s ease-in-out infinite' : 'none',
									transition: 'all .2s'
								}
							})
						})),
					// 文字：进行中 / 已结束 / 疑似卡住
					h('div', {
						style: {
							fontSize: '11px', lineHeight: '1.4',
							color: stale ? '#b54708' : (running && !done ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)'),
							fontWeight: running && !done ? 600 : 400
						}
					},
						stale ? '疑似卡住 · ' + (DRAFT_LABEL[r.status] || r.status)
							: running && !done ? '进行中 · ' + (RUN_TEXT[r.status] || r.status)
								: (DRAFT_LABEL[r.status] || r.status) + ' · 第 ' + (cur + 1) + '/' + DRAFT_STAGES.length + ' 步'),
					// 时间戳（有就显示，方便判断新鲜度）
					r.started_at ? h('div', { style: { fontSize: '10px', color: 'var(--dsw-alias-label-secondary)', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' } },
						String(r.started_at).slice(5, 16)) : null)
			}

			// ⚠️ minWidth:0 是这一版的关键，不是随手加的。
			// flex 子项的 min-width 默认是 auto = 内容最小宽度。这张表列宽加起来 1000px
			// 上下，于是整列的 min-width 被撑到 1000px；内容区只有 700 出头，
			// 页面就被推到视口右边外面去了。
			// 之前两版抽屉「右缘超出屏幕、右上角 ✕ 被裁」，根子在这里，不在定位方式上：
			// 浮层贴着这个宽 1000px 的盒子右边放，自然落到屏幕外面。
			// 有了 minWidth:0，表格退回 S.wrap 自己的横向滚动条，页面宽度回到内容区宽度，
			// 浮层的 right:0 才真的是「内容区的右边」。
			// position:relative 是给下面那个 absolute 抽屉当定位祖先用的。
			return h('div', { style: { display: 'flex', flexDirection: 'column', minHeight: 0, minWidth: 0, flex: '1 1 auto', position: 'relative' } },
				h('div', { style: S.head },
					h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
						h('h1', { style: S.h1 }, '我的创作'),
						h('button', {
							style: Object.assign({}, S.mini, { marginLeft: 'auto' }),
							type: 'button', disabled: !!props.busy,
							onClick: () => props.onNewConfig()
						}, '＋ 新建创作')),
					h('p', { style: S.sub }, props.loading
						? '正在读取 SQLite…'
						: '共 ' + drafts.length + ' 篇。'
							+ (waiting.length ? '待写 ' + waiting.length + ' 篇（在配置里点「开始创作」才会写）。' : '')
							+ ' 状态机：' + DRAFT_STAGES.map((x) => DRAFT_LABEL[x]).join(' → '))),
				h('div', { style: S.body },
					props.error ? h('div', { style: S.err }, '数据层不可用：' + props.error) : null,
					drafts.length === 0 && !props.loading
						? h('div', { style: S.placeholder },
							'还没有稿子。两条路：',
							h('div', { style: { marginTop: '6px' } },
								'· 点右上角【＋ 新建创作】，自己填主题和素材；'),
							h('div', null,
								'· 或到「选题库」点【去创作】，把选题带进创作配置。'),
							h('div', { style: { marginTop: '6px' } },
								'两条路都会先停在「创作配置」，点【开始创作】才真正动笔。'))
						: h('div', { style: D.cardGrid },
							pageRows.map((r) => {
								// ── 卡片式布局（2026-12-10 换）──
								//
								// 原来是一张大表格，13 列。问题：
								//   · 一行要横向滚很远，标题和操作不同屏
								//   · 封面列只有 76px，图几乎看不清
								//   · 没有摘要，看不出这篇讲什么，只能靠标题猜
								//   · 1980 宽也一屏只看到 3 行
								//
								// 改卡片后：一屏 5-6 张，封面能看清，标题+摘要+标签三层信息，
								// 操作收成图标（7 个文字按钮放不下，一换行卡片高度就乱）。
								//
								// 无封面时给一块**渐变占位**（颜色按 id 取模，同一篇永远是同一色）：
								// 79 篇里只有 6 篇有真封面，全留白比表格还难看。
								const cov = coverUrl(r)
								const stage = String(r.status || '')
								const sbCls = stage === 'draftbox' ? 'sb-ok'
									: stage === 'queued' ? 'sb-queued'
										: (stage === 'draft' || stage === 'polished' || stage === 'reviewed') ? 'sb-draft'
											: 'sb-done'
								const stageText = DRAFT_LABEL[stage] || stage || '—'
								const ncClass = 'nc' + ((Number(r.id) || 0) % 6 + 1)

								return h('div', {
									key: 'card' + r.id,
									style: D.card,
									title: '点击查看详情',
									onClick: () => props.onOpen(r)
								},
									// ── 封面区 16:9 ──
									h('div', { style: D.coverWrap },
										cov
											? h('img', {
												src: cov,
												style: D.coverImg,
												alt: r.title || '封面',
												loading: 'lazy',
												title: (r.title || '') + '　（点击放大）',
												onClick: (e) => {
													// 点封面 = 放大看，不要冒泡成「打开详情」
													e.stopPropagation()
													const zoom = props.onZoomCover
													if (typeof zoom === 'function') {
														zoom(cov, r.title || '',
															(r.word_count ? r.word_count + ' 字' : '') + (r.skill ? '　·　' + r.skill : ''))
													}
												}
											})
											// 默认封面：渐变色 + 图标 + 提示
											: h('div', { style: Object.assign({}, D.noCover, D[ncClass]) },
												h('div', { style: D.noCoverGlyph },
													h('svg', {
														viewBox: '0 0 24 24', width: 30, height: 30,
														fill: 'none', stroke: 'currentColor', strokeWidth: 1.4,
														strokeLinecap: 'round', strokeLinejoin: 'round'
													},
														h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 2 }),
														h('circle', { cx: 8.5, cy: 9.5, r: 1.4 }),
														h('path', { d: 'M21 16l-5-5L5 20' }))),
												h('div', { style: D.noCoverHint }, '待配封面')),
										cov ? h('div', { style: D.badgeTag }, 'article') : null,
										h('div', { style: Object.assign({}, D.statusBadge, D[sbCls]) }, stageText)),

									// ── 正文 ──
									h('div', { style: D.cardBody },
										h('div', { style: D.cardTitle }, r.title || '（无标题）'),
										r.digest ? h('div', { style: D.cardExcerpt }, r.digest) : null,
										// 标题待复核：有候选就提示，点一个替换（原来在标题下面竖排 3 个按钮）
										r.retitle && (r.retitle_options || []).length
											? h('div', {
												style: D.warnRow,
												title: '点候选直接替换标题',
												onClick: (e) => { e.stopPropagation(); props.onPickTitle && props.onPickTitle(r) }
											}, '⚠　标题待复核 · ' + (r.retitle_options || []).length + ' 个候选')
											: null,
										h('div', { style: D.metaRow },
											r.track ? h('span', { style: D.tagChip, title: trackParent(r.track) || '' }, r.track) : null,
											h('span', null, (r.word_count || '—') + ' 字'),
											h('span', { style: D.metaDot }),
											h('span', null, (r.images_count || 0) + ' 张图'),
											h('span', { style: D.metaDot }),
											h('span', { title: r.created_at || '' },
												String(r.created_at || '').slice(5, 10) || '—'))),

									// ── 图标操作栏 ──
									h('div', { style: D.cardActions, onClick: (e) => e.stopPropagation() },
										cardIconBtn('illustrate', '配图（生成封面 + 正文图）',
											() => props.onComposeImages && props.onComposeImages(r),
											{ primary: true, disabled: !!props.busy }),
										cardIconBtn('typeset', '排版（选模版 / 配色 / 预览）',
											() => props.onTypeset && props.onTypeset(r),
											{ disabled: !!props.busy || !r.path }),
										cardIconBtn('fulltext', '全文（看 Markdown 原文）',
											() => props.onPreview(r)),
										cardIconBtn('detail', '详情（配置、赛道、发布账号）',
											() => props.onOpen(r)),
										h('div', { style: D.actSep }),
										cardIconBtn('cover', '制作封面（跳到绘图台）',
											() => props.onMakeCover && props.onMakeCover(r)),
										cardIconBtn('insertImg', '插入图位（把配图按位置插进正文）',
											() => props.onAdvance && props.onAdvance(r),
											{ disabled: !!props.busy }),
										cardIconBtn('publish', '发布到公众号草稿箱',
											() => props.onPublish && props.onPublish(r),
											{ disabled: !!props.busy }),
										h('div', { style: { flex: '1 1 auto' } }),
										cardIconBtn('remove', '归档这篇（从列表移除）',
											() => props.onRemove(r),
											{ danger: true }))
								)
							}))
				,
				// 翻页条：只有一页时不渲染
				pageCount > 1
					? h('div', {
						style: {
							display: 'flex', gap: '8px', alignItems: 'center',
							justifyContent: 'center', padding: '12px 0 4px',
							fontSize: '12.5px', color: 'var(--dsw-alias-label-secondary)'
						}
					},
						h('button', {
							type: 'button', disabled: page === 0,
							style: Object.assign({}, S.mini, page === 0 ? { opacity: .45 } : null),
							onClick: () => gotoPage(page - 1)
						}, '上一页'),
						h('span', null, '第 ' + (page + 1) + ' / ' + pageCount + ' 页 · 共 ' + drafts.length + ' 篇'),
						h('button', {
							type: 'button', disabled: page >= pageCount - 1,
							style: Object.assign({}, S.mini, page >= pageCount - 1 ? { opacity: .45 } : null),
							onClick: () => gotoPage(page + 1)
						}, '下一页'))
					: null
				),

				sel ? h('div', { style: S.drawerPaneMask, onClick: () => props.onOpen(null) }) : null,
				sel ? h('div', { style: S.drawerPane },
					h('button', { style: S.close, type: 'button', onClick: () => props.onOpen(null), title: '关闭（Esc）' }, '✕'),
					h('div', { style: S.drawerHead },
						h('h2', { style: { margin: 0, fontSize: '16.5px', fontWeight: 650 } }, sel.title || '（未命名）'),
						h('div', { style: { marginTop: '8px', display: 'flex', gap: '6px', flexWrap: 'wrap' } },
							stageChip(sel.status),
							h('span', { style: S.tag }, (sel.skill_class || '?') + ' 类'),
							h('span', { style: S.tag }, sel.track || '未设赛道'),
							h('span', { style: S.tag }, sel.skill || '未记技能'))),
					h('div', { style: S.drawerBody },
						sel.digest ? h('div', { style: S.block },
							h('div', { style: S.blockTitle }, '摘要'),
							h('div', { style: D.v }, sel.digest)) : null,
						h('div', { style: S.block },
							h('div', { style: S.blockTitle }, '创作配置'),
							h('div', { style: D.k }, '主题'),
							h('div', { style: D.v }, sel.theme || sel.title || '（未设主题）'),
							h('div', { style: Object.assign({}, D.k, { marginTop: '8px' }) }, '用户要求（观点）'),
							h('div', { style: D.v }, sel.requirement || sel.viewpoint || '（未设要求）'),
							h('div', { style: Object.assign({}, D.k, { marginTop: '8px' }) },
								'参考素材 ' + (sel.materials ? '（' + sel.materials.length + ' 字）' : '')),
							h('div', { style: Object.assign({}, D.v, { whiteSpace: 'pre-wrap', maxHeight: '120px', overflow: 'auto' }) },
								sel.materials || '（未填素材）'),
							sel.status === 'queued'
								? h('button', {
									style: S.btn, type: 'button', disabled: !!props.busy,
									onClick: () => props.onReconfig(sel)
								}, '改配置并另建重写稿')
								: null),
						h('div', { style: S.block },
							h('div', { style: S.blockTitle }, '作者观点（从选题带过来）'),
							h('div', { style: D.v }, sel.viewpoint || '（未设观点）')),
						h('div', { style: S.block },
							h('div', { style: D.blockTitle }, '进度'),
							h('div', { style: D.v },
								['字数 ' + (sel.word_count || '—'),
									'审稿问题 ' + (sel.review_issues || 0),
									'配图 ' + (sel.images_count || 0) + ' 张'].join(' · '))),
						h('div', { style: S.block },
							h('div', { style: D.blockTitle }, '资产'),
							h('div', { style: D.v }, '草稿目录：' + (sel.path || '—')),
							h('div', { style: D.v }, '封面：' + (sel.cover || '—'))),
						h('div', { style: S.block },
							h('div', { style: D.blockTitle }, '来源'),
							h('div', { style: D.v }, sourceTextOf(sel) || '（无来源）'),
							h('div', { style: D.k }, '选题方案 #' + (sel.topic_id ?? '—')
								+ '｜' + (sel.source_platform || '') + ' ' + (sel.topic_source_key || ''))),
						h('div', { style: S.block },
							h('div', { style: D.blockTitle }, '时间'),
							h('div', { style: D.k }, '创建 ' + (sel.created_at || '—') + '｜更新 ' + (sel.updated_at || '—'))),
						DRAFT_ACTION[sel.status]
							? h('div', { style: S.block },
								h('div', { style: D.blockTitle }, '下一步'),
								h('button', {
									style: S.btn, type: 'button', disabled: !!props.busy,
									onClick: () => props.onAdvance(sel)
								}, DRAFT_ACTION[sel.status]),
								h('div', { style: Object.assign({}, S.doc, { marginTop: '8px', fontSize: '11.5px' }) },
									'会触发 Agent 按 skill 推进到下一阶段，并把产出回写到这里。'))
								: null)
						) : null,

						// 入草稿箱选号弹窗：挂在**本组件**里，不再用外层那一层。
						// 之前它渲染在 AppView 的 render-prop 数组里，位置在 view 之后，
						// 但从「我的创作」点按钮时那段没被执行到，表现就是点了完全没反应。
						// 挪到这里以后，「点按钮」和「渲染弹窗」在同一个组件里，脱不了节。
						// 排版面板同理（2026-12-09）：同一个坑不踩第二次。
						typesetBox ? h(TypesetPanel, {
							key: 'typeset-' + typesetBox.id,
							draft: typesetBox,
							// onToast 从 props 传：复制成功之类的一次性提示走宿主那套
							onToast: props.onToast,
							// 发布：复用「我的创作」那套选号弹窗 + 完整发布链路。
							// 先关掉排版面板，否则两层弹窗叠着，选号框会被压在下面。
							onPublish: props.onPublish
								? (d) => { setTypesetBox(null); props.onPublish(d || typesetBox) }
								: null,
							onClose: () => setTypesetBox(null)
						}) : null,
						publishBox ? h('div', {
						style: {
							position: 'fixed', inset: 0, zIndex: 70, background: 'rgba(0,0,0,0.55)',
							display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '20px'
						},
						onClick: () => setPublishBox(null)
					},
						h('div', {
							style: {
								background: 'var(--dsw-alias-bg-primary, #fff)',
								borderRadius: '12px', padding: '20px 22px',
								minWidth: '420px', maxWidth: '560px',
								boxShadow: '0 20px 60px rgba(0,0,0,0.35)',
								display: 'flex', flexDirection: 'column', gap: '14px'
							},
							onClick: (ev) => ev.stopPropagation()
						},
							h('div', { style: { fontSize: '15px', fontWeight: 650 } }, '发到哪个公众号的草稿箱'),
							h('div', {
								style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.6 }
							}, '《' + ((publishBox.draft && publishBox.draft.title) || '') + '》'),
							// 账号列表：单选
							h('div', {
								style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)' }
							}, '共 ' + publishBox.accounts.length + ' 个已配置的公众号，选一个作为本次目标：'),
							h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
								publishBox.accounts.map((a) => h('label', {
									key: 'acc' + a.slot,
									style: {
										display: 'flex', alignItems: 'center', gap: '10px',
										padding: '10px 12px', borderRadius: '8px', cursor: 'pointer',
										border: '1px solid ' + (publishBox.account && publishBox.account.slot === a.slot
											? '#0b6bcb'
											: 'color-mix(in srgb, var(--dsw-alias-label-primary) 18%, transparent)'),
										background: publishBox.account && publishBox.account.slot === a.slot
											? 'color-mix(in srgb, #0b6bcb 8%, transparent)' : 'transparent'
									}
								},
									h('input', {
										type: 'radio', name: 'pubacc',
										checked: !!(publishBox.account && publishBox.account.slot === a.slot),
										onChange: () => setPublishBox((b) => Object.assign({}, b, { account: a }))
									}),
									h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
										h('span', { style: { fontSize: '13px', fontWeight: 600 } }, a.name),
										h('span', {
											style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' }
										}, '账号 ' + a.slot + ' · ' + a.appId.slice(0, 10) + '…'))))),
							// 方式不再给选项（2026-11-21）。
							// 公众号没有「直接发布」接口，能做的只有 draft/add —— 投进草稿箱。
							// 摆一个「直接群发」的开关会让人以为程序能替他发出去，
							// 实际到后台还得自己点，反而误导。
							h('div', {
								style: {
									fontSize: '12px', lineHeight: 1.7,
									padding: '9px 12px', borderRadius: '8px',
									background: 'color-mix(in srgb, #0b6bcb 7%, transparent)',
									border: '1px solid color-mix(in srgb, #0b6bcb 30%, transparent)'
								}
							},
								'只投进草稿箱，不会群发。投递成功后去公众号后台看一眼，确认无误再在后台点群发。'),
							h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '4px' } },
								h('button', {
									type: 'button',
									style: { padding: '7px 16px', borderRadius: '6px', cursor: 'pointer' },
									onClick: () => setPublishBox(null)
								}, '取消'),
								h('button', {
									type: 'button',
									style: {
										padding: '7px 18px', borderRadius: '6px', cursor: publishBox.account ? 'pointer' : 'default',
										background: publishBox.account ? '#0b6bcb' : 'color-mix(in srgb, var(--dsw-alias-label-primary) 15%, transparent)',
										color: publishBox.account ? '#fff' : 'inherit',
										border: 'none', fontWeight: 600
									},
									disabled: !publishBox.account || pendingPublish,
									onClick: () => publishDraft(publishBox.draft, publishBox.account, 'draft')
								}, pendingPublish ? '投递中…' : '投进草稿箱')))) : null
				)
		}

		// ── 记下灵感弹窗（2026-11-21 加）──────────────────────────────
		//
		// 从爆文库某一行点【记下灵感】打开。与灵感笔记页的「记一条」是**同一个数据出口**
		// （都走 /api/workbench/inspirations），区别只有两点：
		//   ① 来源已经预填好（就是点的那篇爆文），不能改 —— 改了就失去「从这条来的」含义
		//   ② 是弹窗不是常驻输入框，因为人是从列表里看到爆文临时起意，不该被拽走
		function InspirationDialog(props) {
			const row = props.row || {}
			const plat = props.platform || 'gzh'
			const [text, setText] = React.useState('')
			const [images, setImages] = React.useState([])
			const [busy, setBusy] = React.useState(false)
			const taRef = React.useRef(null)

			React.useEffect(() => {
				// 打开就聚焦输入框：这类弹窗的下一步动作永远是「打字」
				if (taRef.current && taRef.current.focus) taRef.current.focus()
			}, [])

			const submit = async () => {
				const t = String(text || '').trim()
				if (!t) { props.onToast && props.onToast('先写点什么'); return }
				setBusy(true)
				try {
					const src = {
						platform: plat,
						key: row.key || '',
						title: row.title || '',
						url: row.url || '',
						hot: row.hot || 0,
						account: row.account || '',
						date: row.date || row.source_date || ''
					}
					// 诊断：弹窗提交时把 source 打出来
					try {
						console.log('[灵感笔记·弹窗] 提交 payload =', JSON.stringify({ text: t, images: images.length + ' 张', source: src }, null, 2))
					} catch (e) { /* 忽略 */ }
					await props.onAdd({ text: t, images, source: src })
					if (props.onToast) props.onToast('已记下，来源：' + (src.title || '（无标题）').slice(0, 20))
					props.onClose()
				} catch (err) {
					props.onToast && props.onToast('保存失败：' + String((err && err.message) || err))
				} finally { setBusy(false) }
			}

			return h('div', {
				style: {
					position: 'fixed', inset: 0, zIndex: 85, background: 'rgba(0,0,0,0.55)',
					display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '24px'
				},
				onClick: () => props.onClose()
			},
				h('div', {
					style: {
						background: 'var(--dsw-alias-bg-layer-1)', borderRadius: '12px',
						width: '620px', maxWidth: '100%', maxHeight: '86vh', overflow: 'auto',
						padding: '18px 20px', display: 'flex', flexDirection: 'column', gap: '12px',
						boxShadow: '0 20px 60px rgba(0,0,0,0.35)'
					},
					onClick: (ev) => ev.stopPropagation()
				},
					h('div', null,
						h('div', { style: { fontSize: '15px', fontWeight: 650 } }, '记下灵感'),
						h('div', { style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', marginTop: '4px' } },
							'这条会存进「灵感笔记」，并把下面这篇爆文记成它的来源。')),

					// 来源：已锁定，只展示不可改
					h('div', {
						style: {
							display: 'flex', gap: '8px', alignItems: 'center',
							padding: '8px 11px', borderRadius: '8px',
							background: 'color-mix(in srgb, #0b6bcb 6%, transparent)',
							border: '1px solid color-mix(in srgb, #0b6bcb 26%, transparent)'
						}
					},
						h('span', { style: Object.assign({}, S.tag, { flex: '0 0 auto' }) },
							plat === 'xhs' ? '小红书' : '公众号'),
						h('div', { style: { minWidth: 0, flex: '1 1 auto' } },
							h('div', { style: { fontSize: '12.5px', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
								row.title || '（无标题）'),
							row.account
								? h('div', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)', marginTop: '2px' } }, row.account)
								: null),
						row.url
							? h('a', {
								href: row.url, target: '_blank', rel: 'noreferrer noopener',
								style: { fontSize: '11px', color: '#0b6bcb', textDecoration: 'none', flex: '0 0 auto' }
							}, '原文 ↗')
							: null),

					h('textarea', {
						ref: taRef,
						value: text,
						placeholder: '看到这条你想到了什么？一句话就行。',
						onChange: (e) => setText(e.target.value),
						onKeyDown: (e) => {
							if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); submit() }
						},
						style: Object.assign({}, S.textarea, { minHeight: '96px', marginTop: 0 })
					}),

					// 参考图（最多 5 张）
					h('div', { style: { display: 'flex', gap: '7px', alignItems: 'center', flexWrap: 'wrap' } },
						h('span', { style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', flex: '0 0 auto' } },
							'参考图 ' + images.length + '/5'),
						images.map((img, k) => h('div', {
							key: 'd' + k,
							style: { position: 'relative', width: '44px', height: '44px', borderRadius: '7px', overflow: 'hidden', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)' }
						},
							h('img', { src: img.dataUrl, alt: '', style: { width: '100%', height: '100%', objectFit: 'cover', display: 'block' } }),
							h('button', {
								type: 'button', title: '移除',
								onClick: () => setImages(images.filter((_, i2) => i2 !== k)),
								style: {
									position: 'absolute', top: 0, right: 0, width: '15px', height: '15px',
									border: 0, borderRadius: '0 0 0 6px', cursor: 'pointer',
									background: 'rgba(0,0,0,.62)', color: '#fff', fontSize: '10px', lineHeight: '15px', padding: 0
								}
							}, '×'))),
						images.length < 5
							? h('label', {
								style: {
									width: '44px', height: '44px', borderRadius: '7px', cursor: 'pointer',
									border: '1px dashed color-mix(in srgb, var(--dsw-alias-label-primary) 30%, transparent)',
									display: 'flex', alignItems: 'center', justifyContent: 'center',
									fontSize: '16px', color: 'var(--dsw-alias-label-secondary)'
								},
								title: '添加参考图（最多 5 张）'
							},
								'＋',
								h('input', {
									type: 'file', accept: 'image/*', multiple: true, style: { display: 'none' },
									onChange: (e) => {
										const files = Array.from(e.target.files || [])
										e.target.value = ''
										const room = 5 - images.length
										files.slice(0, room).forEach((f) => {
											if (f.size > 12 * 1024 * 1024) {
												props.onToast && props.onToast('单张上限 12MB：' + f.name)
												return
											}
											const fr = new FileReader()
											fr.onload = () => setImages((prev) => (prev.length >= 5 ? prev : prev.concat([{
												name: f.name, dataUrl: String(fr.result || ''), bytes: f.size
											}])))
											fr.readAsDataURL(f)
										})
										if (files.length > room) {
											props.onToast && props.onToast('最多 5 张，多出的 ' + (files.length - room) + ' 张没有加入')
										}
									}
								})) : null),

					h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '2px' } },
						h('button', {
							type: 'button', onClick: () => props.onClose(),
							style: { padding: '7px 16px', borderRadius: '7px', cursor: 'pointer', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', background: 'transparent', color: 'inherit', font: 'inherit' }
						}, '取消'),
						h('button', {
							type: 'button', disabled: busy || !String(text).trim(), onClick: submit,
							style: {
								padding: '7px 18px', borderRadius: '7px', cursor: (busy || !String(text).trim()) ? 'default' : 'pointer',
								border: 0, fontWeight: 650,
								background: (busy || !String(text).trim()) ? 'color-mix(in srgb, var(--dsw-alias-label-primary) 15%, transparent)' : '#0b6bcb',
								color: (busy || !String(text).trim()) ? 'inherit' : '#fff'
							}
						}, busy ? '保存中…' : '记下（Ctrl+Enter）'))))
		}

		// ── 爆文库选择器（2026-11-21 加）──────────────────────────────
		//
		// 给「灵感笔记」选来源用。要求：**只能选一篇**。
		// 所以这里是单选（点一行就关窗回调），不是多选列表。
		//
		// 为什么不复用 ViralLibrary：那个组件自带平台/日期/分类/排序/分页
		// 一整套状态，还有采集按钮，塞进弹窗里太重。这里只做一件事：
		// 列出某一天某个平台的爆文，点一条选走。
		function ViralPicker(props) {
			const [plat, setPlat] = React.useState('gzh')
			const [day, setDay] = React.useState('')
			const [dates, setDates] = React.useState([])
			const [counts, setCounts] = React.useState({})   // 每个日期多少条，用于下拉标注
			const [rows, setRows] = React.useState([])
			const [loading, setLoading] = React.useState(true)
			const [q, setQ] = React.useState('')
			const [err, setErr] = React.useState('')

			// 元信息：有哪些日期可看
			//
			// ⚠️ 不能直接用 meta.latest（2026-11-21 踩过）：
			// latest 只是「日期列表里最大的那个」，不代表那天有数据。
			// 实测快照里 latest=2026-11-19 但那天 0 条（当天采集失败/还没采），
			// 于是选择器打开就是空列表 —— 用户根本选不了，保存后自然没有来源。
			// 现在按 counts 挑「最近一个有数据的日期」，全空才退回 latest。
			React.useEffect(() => {
				let alive = true
				setLoading(true)
				apiGet('/api/workbench/' + plat + '?meta=1').then((d) => {
					if (!alive) return
					const meta = (d && d.meta) || {}
					const counts = meta.counts || {}
					const ds = (meta.dates || []).slice().sort().reverse()
					setDates(ds)
					setCounts(counts)
					// 从新到旧找第一个有数据的日期
					const withData = ds.filter((x) => (counts[x] || 0) > 0)
					const pick = withData[0] || meta.latest || ds[0] || ''
					setDay(pick)
					if (!ds.length) { setRows([]); setLoading(false) }
				}).catch((e) => { if (alive) { setErr(String((e && e.message) || e)); setLoading(false) } })
				return () => { alive = false }
			}, [plat])

			// 选定日期后取明细
			React.useEffect(() => {
				if (!day) return
				let alive = true
				setLoading(true)
				apiGet('/api/workbench/' + plat + '?date=' + encodeURIComponent(day)).then((d) => {
					if (!alive) return
					setRows(Array.isArray(d && d.rows) ? d.rows : [])
					setLoading(false)
				}).catch((e) => { if (alive) { setErr(String((e && e.message) || e)); setLoading(false) } })
				return () => { alive = false }
			}, [plat, day])

			const kw = String(q || '').trim().toLowerCase()
			const shown = kw
				? rows.filter((r) => String(r.title || '').toLowerCase().indexOf(kw) >= 0
					|| String(r.account || '').toLowerCase().indexOf(kw) >= 0)
				: rows

			return h('div', {
				style: {
					position: 'fixed', inset: 0, zIndex: 80, background: 'rgba(0,0,0,0.55)',
					display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '24px'
				},
				onClick: () => props.onClose()
			},
				h('div', {
					style: {
						background: 'var(--dsw-alias-bg-layer-1)', borderRadius: '12px',
						width: '820px', maxWidth: '100%', maxHeight: '84vh',
						display: 'flex', flexDirection: 'column',
						boxShadow: '0 20px 60px rgba(0,0,0,0.35)'
					},
					onClick: (ev) => ev.stopPropagation()
				},
					h('div', { style: { padding: '15px 18px 11px', borderBottom: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)' } },
						h('div', { style: { fontSize: '15px', fontWeight: 650 } }, '从爆文库选一篇'),
						h('div', { style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', marginTop: '4px' } },
							'只能关联一篇。选中后这条灵感就记着「这话是从哪看到的」。'),
						h('div', { style: { display: 'flex', gap: '7px', marginTop: '10px', flexWrap: 'wrap', alignItems: 'center' } },
							['gzh', 'xhs'].map((k) => h('button', {
								key: 'p' + k, type: 'button',
								onClick: () => setPlat(k),
								style: {
									padding: '4px 12px', borderRadius: '999px', cursor: 'pointer', fontSize: '12px',
									border: '1px solid ' + (plat === k ? 'var(--dsw-alias-label-primary)' : 'color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)'),
									background: plat === k ? 'var(--dsw-alias-label-primary)' : 'transparent',
									color: plat === k ? 'var(--dsw-alias-bg-layer-1)' : 'var(--dsw-alias-label-secondary)'
								}
							}, k === 'gzh' ? '公众号' : '小红书')),
							dates.length
								? h('select', {
									value: day, onChange: (e) => setDay(e.target.value),
									style: { padding: '4px 9px', borderRadius: '7px', fontSize: '12px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', background: 'transparent', color: 'inherit', outline: 'none' }
								}, dates.slice(0, 30).map((d2) => h('option', { key: d2, value: d2 },
									d2 + ((counts[d2] || 0) === 0 ? '（无数据）' : '（' + counts[d2] + ' 条）'))))
								: null,
							h('input', {
								value: q, placeholder: '搜标题 / 账号',
								onChange: (e) => setQ(e.target.value),
								style: { padding: '5px 10px', borderRadius: '7px', flex: '1 1 140px', fontSize: '12px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', background: 'transparent', color: 'inherit', outline: 'none' }
							}))),
					h('div', { style: { flex: '1 1 auto', overflow: 'auto', padding: '10px 14px 14px' } },
						err ? h('div', { style: S.err }, err) : null,
						loading
							? h('div', { style: { padding: '20px', fontSize: '12.5px', color: 'var(--dsw-alias-label-secondary)' } }, '正在读取…')
							: shown.length === 0
								? h('div', { style: S.placeholder },
									rows.length === 0
										? ('「' + (day || '未选日期') + '」这天没有数据。'
											+ (dates.length > 1 ? '上面换个日期试试，' : '')
											+ '或到「爆文库」点【采集爆文】。')
										: ('没有匹配「' + q + '」的。'))
								: h('div', { style: { display: 'flex', flexDirection: 'column', gap: '7px' } },
									shown.map((r, idx) => h('button', {
										key: 'r' + (r.key || idx), type: 'button',
										onClick: () => props.onPick(r, plat),
										style: {
											textAlign: 'left', padding: '9px 11px', borderRadius: '8px', cursor: 'pointer',
											border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 18%, transparent)',
											background: 'transparent', color: 'inherit', font: 'inherit'
										},
										onMouseEnter: (ev) => { ev.currentTarget.style.background = 'color-mix(in srgb, #0b6bcb 7%, transparent)' },
										onMouseLeave: (ev) => { ev.currentTarget.style.background = 'transparent' }
									},
										h('div', { style: { fontSize: '12.5px', fontWeight: 600, lineHeight: 1.5 } }, r.title || '（无标题）'),
										h('div', { style: { display: 'flex', gap: '9px', marginTop: '5px', flexWrap: 'wrap', fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' } },
											r.account ? h('span', null, r.account) : null,
											r.hot ? h('span', null, fmtHot(r.hot)) : null,
											(r.cats && r.cats.length) ? h('span', null, r.cats.slice(0, 2).join(' / ')) : (r.category ? h('span', null, r.category) : null),
											r.date ? h('span', null, r.date) : null))))),
					h('div', { style: { padding: '10px 18px', borderTop: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', display: 'flex', justifyContent: 'flex-end' } },
						h('button', {
							type: 'button', onClick: () => props.onClose(),
							style: { padding: '6px 16px', borderRadius: '7px', cursor: 'pointer', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', background: 'transparent', color: 'inherit', font: 'inherit' }
						}, '取消'))))
		}

		// ── 灵感笔记（2026-11-21 加）──────────────────────────────────
		//
		// 与「每日热榜 → 手动投料」的关系：那套是把外部热点贴进来立刻分析，
		// 这里是**先攒着自己的念头**，什么时候转选题由人定。
		// 两者共用 materials/inbox 落图，但记录进 inspirations 表，能查、能管、能挂标签。
		//
		// 状态机：inbox（刚记）→ analyzing（分析中）→ done（已出选题）/ dropped（弃用）
		const INSP_STATUS = { inbox: '待处理', analyzing: '分析中', done: '已转选题', dropped: '已弃用' }
		const INSP_CHIP = {
			inbox: { background: 'color-mix(in srgb, #0b6bcb 10%, transparent)', color: '#0b6bcb' },
			analyzing: { background: 'color-mix(in srgb, #b54708 10%, transparent)', color: '#b54708' },
			done: { background: 'color-mix(in srgb, #1a7f37 10%, transparent)', color: '#1a7f37' },
			dropped: { background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent)', color: 'var(--dsw-alias-label-secondary)' }
		}

		function InspirationLibrary(props) {
			const list = props.items || []
			const [text, setText] = React.useState('')
			// 参考图（最多 5 张）与灵感来源（只能关联一篇爆文）。
			// 2026-11-21 改：原来这两个位置是「赛道 / 标签」输入框，
			// 用户明确要求换成这两个 —— 它们才是记灵感时真正缺的东西：
			// 一张图能记住当时的画面，一条来源能记住这话是从哪看到的。
			const [images, setImages] = React.useState([])      // [{name,dataUrl,bytes}]
			const [source, setSource] = React.useState(null)    // {platform,key,title,url,...}
			const [pickOpen, setPickOpen] = React.useState(false) // 爆文库选择器
			const [busy, setBusy] = React.useState(false)
			const [filter, setFilter] = React.useState('all')
			// 分页（2026-11-21 加）：右栏卡片是长文本，一屏放不下几条，
			// 一次全渲染出来会拉成很长的滚动条，找一条得滑很久。
			// 每页 6 条 = 3 列 × 2 行，翻页代替长滚动。
			const PAGE_SIZE = 6
			const [page, setPage] = React.useState(0)
			const [expanded, setExpanded] = React.useState(null)
			const taRef = React.useRef(null)
			// 翻页后要把它滚回顶部，否则停在第 3 页的位置看第 1 页，一片空白。
			const rightRef = React.useRef(null)

			// ── 左右分栏的宽度测量（2026-11-21 加）────────────────
			// 手绘稿要求：左栏填表单，右栏看列表。
			//
			// 为什么用 ResizeObserver 而不是 CSS 媒体查询：
			// ① 这套界面全是内联样式，写不了 @media；
			// ② 真正决定可用宽度的是「侧边栏开合后的内容区」，
			//    不是 window.innerWidth —— 侧边栏一展开，
			//    窗口明明很宽，内容区却可能只剩 700px。
			// 实测容器宽度才能得到用户真正看到的那个数。
			const wrapRef = React.useRef(null)
			const [wrapW, setWrapW] = React.useState(0)
			React.useEffect(() => {
				const el = wrapRef.current
				if (!el) return undefined
				setWrapW(el.clientWidth || 0)
				if (typeof ResizeObserver === 'undefined') {
					// 老环境兜底：退化成「按窗口宽度判断」，至少不会白屏
					const onResize = () => setWrapW(el.clientWidth || 0)
					window.addEventListener('resize', onResize)
					return () => window.removeEventListener('resize', onResize)
				}
				const ro = new ResizeObserver((entries) => {
					const w = (entries[0] && entries[0].contentRect && entries[0].contentRect.width) || 0
					setWrapW(w)
				})
				ro.observe(el)
				return () => ro.disconnect()
			}, [])

			// 左栏固定宽度。360px 是「一行能放下来源标题 + 原文链接」的下限，
			// 再窄来源行就要换行两次。
			const LEFT_W = 360
			// 左右两栏共用同一套面板样式（2026-11-21）：底色 + 边框 + 圆角。
			// 抽成常量而不是各写一遍 —— 两栏底色必须一模一样，写两份迟早改漏一处。
			const PANEL_BG = 'color-mix(in srgb, #0b6bcb 4%, transparent)'
			const PANEL_BORDER = '1px solid color-mix(in srgb, #0b6bcb 20%, transparent)'
			// 900px 以下不分栏，改回上下堆叠 —— 硬分栏会让右栏只剩 500px，
			// 卡片被挤成竖条，还不如上下排。
			// wrapW 为 0 表示还没测到（首帧），按分栏渲染，避免先闪一下堆叠再跳回来。
			const split = wrapW === 0 ? true : wrapW >= 900
			// 右栏可用宽度 → 列数。上限 3 列（2026-11-21 从 4 降下来）：
			// 分栏后右栏只有「容器宽 - 360px」，4 列会把卡片压到 290px 上下，
			// 正文一行只放得下十来个字，挤。3 列约 400px，读着舒服。
			// 每个卡片至少 240px（公式里用 250 = 240 + 一点余量），加 10px 间距。
			// 右栏内容宽 = 总宽 - 左栏 - 间距 - 面板边框和内边距（2*1 + 2*12 = 26）。
			const PANEL_PAD = 12
			const rightW = split
				? Math.max(0, wrapW - LEFT_W - 18 - 26)
				: Math.max(0, wrapW - 26)
			const cols = wrapW === 0
				? 3
				: Math.max(1, Math.min(3, Math.floor((rightW + 10) / 250)))

			const submit = async () => {
				const t = String(text || '').trim()
				if (!t) { props.onToast && props.onToast('先写点什么'); return }
				setBusy(true)
				try {
					// 诊断日志（2026-11-21）：来源回显出问题时，先看这里。
					// 打出完整 source 对象（不只是标题），能分清是「没选上」「字段丢了」还是「存丢了」。
					const payload = { text: t, images, source }
					try {
						console.log('[灵感笔记] 提交 payload =', JSON.stringify({
							text: t.slice(0, 20),
							images: images.length + ' 张',
							source: source
						}, null, 2))
					} catch (e) { /* 控制台不可用不影响保存 */ }
					await props.onAdd(payload)
					// 保存成功后明确说一句「有没有来源」——
					// 不依赖控制台，用户当场就能知道这次关联成没成。
					if (props.onToast) {
						props.onToast(source
							? ('已记下，来源：' + (source.title || '（无标题）').slice(0, 20))
							: '已记下（没关联来源）')
					}
					setText(''); setImages([]); setSource(null)
					if (taRef.current) taRef.current.focus()
				} catch (err) {
					props.onToast && props.onToast('保存失败：' + String((err && err.message) || err))
				} finally { setBusy(false) }
			}

			// filtered = 按状态筛完的全集；shown = 当前页要渲染的那一页。
			const filtered = filter === 'all' ? list : list.filter((x) => x.status === filter)
			const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE))
			// 筛选后条数变少时 page 可能越界（比如在第 3 页点了「待处理 1」），
			// 夹一下，否则渲染出一片空白，看着像坏了。
			const cur = Math.min(page, pageCount - 1)
			const shown = filtered.slice(cur * PAGE_SIZE, cur * PAGE_SIZE + PAGE_SIZE)

			React.useEffect(() => {
				const el = rightRef.current
				if (el) el.scrollTop = 0
			}, [cur, filter])

			const counts = {}
			list.forEach((x) => { counts[x.status] = (counts[x.status] || 0) + 1 })

			return h('div', { ref: wrapRef, style: { display: 'flex', flexDirection: 'column', minHeight: 0, flex: '1 1 auto' } },
				h('div', { style: S.head },
					h('h1', { style: S.h1 }, '灵感笔记'),
					h('p', { style: S.sub }, '随时随地记录你的灵感。')),
				// 分栏时 body 只负责横向排布，滚动交给左右两栏各自处理 ——
				// 让 body 自己 overflow:auto 的话，左栏会被整页滚动带走，表单填到一半就找不到了。
				h('div', { style: Object.assign({}, S.body, split
					? { display: 'flex', flexDirection: 'row', gap: '18px', alignItems: 'stretch', overflow: 'hidden' }
					: { display: 'flex', flexDirection: 'column' }) },
					// ── 左栏：填灵感（手绘稿的左侧竖列）──────────────────
					h('div', { style: split
					? { flex: '0 0 auto', width: LEFT_W + 'px', boxSizing: 'border-box',
					    minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column',
					    overflow: 'auto', padding: PANEL_PAD + 'px',
					    background: PANEL_BG, border: PANEL_BORDER, borderRadius: '12px' }
					: { display: 'flex', flexDirection: 'column', width: '100%', minWidth: 0,
					    boxSizing: 'border-box', padding: PANEL_PAD + 'px',
					    background: PANEL_BG, border: PANEL_BORDER, borderRadius: '12px' } },
					props.error ? h('div', { style: S.err }, '数据层不可用：' + props.error) : null,

					// ── 快速记一条：回车即存，不弹窗、不打断 ──
					h('div', { style: {
						// 不再套边框卡片：整栏已经是面板，再框一层就成了「框里套框」，
						// 边缘出现两条平行线，很脏。这里只负责竖向排布 + 把按钮压到底。
						display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0
					} },
					h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px',
						fontSize: '13px', fontWeight: 700, marginBottom: '9px', letterSpacing: '0.2px' } },
						h('span', { style: { width: '3px', height: '13px', borderRadius: '2px',
							background: '#0b6bcb', flex: '0 0 auto' } }),
						'记一条'),
						h('textarea', {
							ref: taRef,
							value: text,
							placeholder: '一句话就行。想到什么写什么，不用组织语言 —— 这里是给自己看的。',
							onChange: (e) => setText(e.target.value),
							onKeyDown: (e) => {
								// Ctrl/Cmd + Enter 提交：普通回车要能换行，不能抢
								if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); submit() }
							},
							style: Object.assign({}, S.textarea, { minHeight: split ? '160px' : '64px', flex: split ? '1 1 auto' : '0 0 auto', marginTop: 0, background: 'var(--dsw-alias-bg-layer-2, #fff)' })
						}),
						// ── 参考图（最多 5 张）──────────────────────────
						// 存的是 dataURL，提交时后端落盘到 materials/inbox/。
						// 用 FileReader 而不是 fetch：不需要经过网络，本地读更快也不会失败。
						h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', marginTop: '16px', flexWrap: 'wrap' } },
							h('span', { style: { fontSize: '12px', width: '66px', whiteSpace: 'nowrap', flex: '0 0 auto', color: 'var(--dsw-alias-label-secondary)' } },
								'参考图 ' + images.length + '/5'),
							images.map((img, k) => h('div', {
								key: 'im' + k,
								style: { position: 'relative', width: '46px', height: '46px', borderRadius: '7px', overflow: 'hidden', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)' }
							},
								h('img', { src: img.dataUrl, alt: '', style: { width: '100%', height: '100%', objectFit: 'cover', display: 'block' } }),
								h('button', {
									type: 'button',
									title: '移除这张',
									onClick: () => setImages(images.filter((_, i2) => i2 !== k)),
									style: {
										position: 'absolute', top: 0, right: 0, width: '16px', height: '16px',
										border: 0, borderRadius: '0 0 0 6px', cursor: 'pointer',
										background: 'rgba(0,0,0,.62)', color: '#fff', fontSize: '11px', lineHeight: '16px', padding: 0
									}
								}, '×'))),
							images.length < 5
								? h('label', {
									style: {
										width: '46px', height: '46px', borderRadius: '7px', cursor: 'pointer',
										border: '1px dashed color-mix(in srgb, var(--dsw-alias-label-primary) 30%, transparent)',
										display: 'flex', alignItems: 'center', justifyContent: 'center',
										fontSize: '17px', color: 'var(--dsw-alias-label-secondary)'
									},
									title: '添加参考图（最多 5 张）'
								},
									'＋',
									h('input', {
										type: 'file', accept: 'image/*', multiple: true, style: { display: 'none' },
										onChange: (e) => {
											const files = Array.from(e.target.files || [])
											e.target.value = ''      // 允许重复选同一张
											const room = 5 - images.length
											files.slice(0, room).forEach((f) => {
												if (f.size > 12 * 1024 * 1024) {
													props.onToast && props.onToast('单张上限 12MB：' + f.name)
													return
												}
												const fr = new FileReader()
												fr.onload = () => setImages((prev) => (prev.length >= 5 ? prev : prev.concat([{
													name: f.name, dataUrl: String(fr.result || ''), bytes: f.size
												}])))
												fr.readAsDataURL(f)
											})
											if (files.length > room) {
												props.onToast && props.onToast('最多 5 张，多出的 ' + (files.length - room) + ' 张没有加入')
											}
										}
									})) : null),

						// ── 灵感来源（只能关联一篇爆文）──────────────────
						h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', marginTop: '10px', flexWrap: 'wrap' } },
							h('span', { style: { fontSize: '12px', width: '66px', whiteSpace: 'nowrap', flex: '0 0 auto', color: 'var(--dsw-alias-label-secondary)' } }, '灵感来源'),
							source
								? h('div', {
									style: {
										display: 'flex', gap: '7px', alignItems: 'center', flex: '1 1 200px', minWidth: 0,
										padding: '5px 9px', borderRadius: '8px',
										background: 'color-mix(in srgb, #0b6bcb 7%, transparent)',
										border: '1px solid color-mix(in srgb, #0b6bcb 28%, transparent)'
									}
								},
									h('span', { style: Object.assign({}, S.tag, { flex: '0 0 auto' }) },
										source.platform === 'xhs' ? '小红书' : '公众号'),
									h('span', {
										style: { fontSize: '12px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: '1 1 auto', minWidth: 0 },
										title: source.title
									}, source.title || '（无标题）'),
									source.url
										? h('a', {
											href: source.url, target: '_blank', rel: 'noreferrer noopener',
											style: { fontSize: '11px', color: '#0b6bcb', textDecoration: 'none', flex: '0 0 auto' }
										}, '原文 ↗')
										: null,
									h('button', {
										type: 'button', title: '取消关联',
										onClick: () => setSource(null),
										style: { border: 0, background: 'transparent', cursor: 'pointer', color: 'var(--dsw-alias-label-secondary)', fontSize: '13px', padding: '0 2px', flex: '0 0 auto' }
									}, '×'))
								: h('button', {
									type: 'button',
									onClick: () => setPickOpen(true),
									style: Object.assign({}, S.mini, { flex: '0 0 auto' })
							}, '从爆文库选一篇')),
						// ── 保存：独立成行、沉到左栏底部（手绘稿要求）──────────────
						// marginTop:auto 让它在表单内容少的时候也贴着底，按钮位置不跳。
						// 上面一条分隔线，把「填什么」和「提交」在视觉上分开。
						h('div', { style: { marginTop: '16px', paddingTop: '14px',
							borderTop: '1px solid color-mix(in srgb, #0b6bcb 16%, transparent)',
							display: 'flex', flexDirection: 'column', flex: '0 0 auto' } },
							h('button', {
								type: 'button', disabled: busy || !String(text).trim(),
								onClick: submit,
								style: Object.assign({}, S.mini, {
									marginTop: 'auto', width: '100%', padding: '10px 12px', borderRadius: '9px',
									background: '#0b6bcb', color: '#fff', borderColor: '#0b6bcb',
									fontWeight: 650, opacity: (busy || !String(text).trim()) ? 0.55 : 1
								})
							}, busy ? '保存中…' : '记下（Ctrl+Enter）')),

						),
					// ── 爆文库选择器（只能选一篇）──────────────────────
					pickOpen
						? h(ViralPicker, {
							onPick: (row, plat) => {
								setSource({
									platform: plat,
									key: row.key || '',
									title: row.title || '',
									url: row.url || '',
									hot: row.hot || 0,
									account: row.account || '',
									date: row.date || row.source_date || ''
								})
								// 顺手把赛道带出来（爆文行里有 track 就用，没有就不设）
								setPickOpen(false)
							},
							onClose: () => setPickOpen(false)
						})
						: null,
					),

					// ── 右栏：灵感列表 ──────────────────────────────
					h('div', { style: split
					? { flex: '1 1 auto', minWidth: 0, minHeight: 0, maxHeight: '100%',
						boxSizing: 'border-box', padding: PANEL_PAD + 'px',
						background: PANEL_BG, border: PANEL_BORDER, borderRadius: '12px',
						overflow: 'hidden', display: 'flex', flexDirection: 'column' }
					: { display: 'flex', flexDirection: 'column', width: '100%', marginTop: '4px',
						boxSizing: 'border-box', padding: PANEL_PAD + 'px',
						background: PANEL_BG, border: PANEL_BORDER, borderRadius: '12px' } },

					// ── 状态筛选 ──
					list.length
					? h('div', { style: { display: 'flex', gap: '6px', margin: '0 0 10px', flexWrap: 'wrap', alignItems: 'center' } },
							[['all', '全部 ' + list.length]].concat(
								Object.keys(INSP_STATUS).map((k) => [k, INSP_STATUS[k] + ' ' + (counts[k] || 0)])
							).map(([k, label]) => h('button', {
								key: 'f' + k, type: 'button',
									onClick: () => { setFilter(k); setPage(0) },
								style: {
									padding: '4px 12px', borderRadius: '999px', cursor: 'pointer', fontSize: '12px',
									border: '1px solid ' + (filter === k ? 'var(--dsw-alias-label-primary)' : 'color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)'),
									background: filter === k ? 'var(--dsw-alias-label-primary)' : 'transparent',
									color: filter === k ? 'var(--dsw-alias-bg-layer-1)' : 'var(--dsw-alias-label-secondary)'
								}
							}, label)))
						: null,

					// ── 列表（滚动区）──
					// 翻页条要常驻右栏底部，不能跟卡片一起滚 —— 否则条目一多，
					// 想翻页得先滚到底。所以外层右栏 overflow:hidden，这一层才是滚动容器。
					h('div', { ref: rightRef, style: { flex: '1 1 auto', minHeight: 0,
						overflowY: 'auto', overflowX: 'hidden' } },
					list.length === 0
						? h('div', { style: Object.assign({}, S.placeholder, { marginTop: '12px' }) },
						'还没有笔记。左边那个框里写一句，Ctrl+Enter 存下来。')
							: h('div', {
							// 卡片网格：列数由容器实测宽度算（cols），最多 3 列。
							// 灵感都是短句，一行一条太浪费纵向空间；但左右分栏后右栏只剩
							// 「容器宽 - 360px」，写死 4 列会把卡片压成竖条，所以按宽度算。
							// 用 minmax(0, 1fr) 而不是 1fr：默认 min-width:auto 会被长内容撑破网格。
							style: {
								marginTop: '12px', display: 'grid', gap: '10px',
								gridTemplateColumns: 'repeat(' + cols + ', minmax(0, 1fr))'
							}
						},
							shown.map((it) => h('div', {
								key: 'i' + it.id,
								style: {
									// 右栏现在是淡蓝面板，卡片若还透明会跟底色糊成一片。
									// 卡片改用页面底色 + 蓝色系实边，从面板里「浮」出来。
									background: 'var(--dsw-alias-bg-layer-1)',
									border: '1px solid color-mix(in srgb, #0b6bcb 22%, transparent)',
									borderRadius: '10px', padding: '12px 13px',
									// 卡片内竖向排列，操作行靠 marginTop:auto 沉到底 ——
									// 同一行卡片高度不一时，按钮还是齐的。
									//
									// minHeight（2026-11-21 第三次调）：306px 在 4 列布局下
									// 跟卡片宽度差不多，看着是个正方形，不像「卡片」。
									// 改成 460px —— 宽约 330 / 高 460 ≈ 1:1.4，
									// 是竖向长方形，读起来更像一张卡片。
									// 内容多的仍会自然撑高（不封顶），这里只是下限。
									display: 'flex', flexDirection: 'column', minWidth: 0,
									// minHeight（2026-11-21 第四次调）：左右分栏后右栏变窄，460px 的下限会让卡片空出一大截。
									// 改成按列数给：3~4 列 340px，1~2 列 420px（窄时卡片本来就更宽，可以高些）。
									minHeight: cols >= 3 ? '340px' : '420px'
								}
							},
								h('div', { style: { display: 'flex', gap: '8px', alignItems: 'flex-start' } },
									h('span', {
										style: Object.assign({ fontSize: '11px', padding: '1px 8px', borderRadius: '999px', whiteSpace: 'nowrap', flex: '0 0 auto' },
											INSP_CHIP[it.status] || {})
									}, INSP_STATUS[it.status] || it.status),
									h('div', {
										// 正文默认 12 行（2026-11-21）。卡片高度到 460px 后，
										// 8 行只占约 176px，剩下的空间还是空着。
										// 12 行 × 约 22px ≈ 263px，正好填满正文区
										// （扣掉状态行 24 + 参考图 60 + 元信息 24 + 按钮 32 + 内边距 24）。
										// 用 -webkit-line-clamp 做多行截断，点一下展开全部；
										// 展开时改用 pre-wrap，保留用户自己敲的换行。
										style: expanded === it.id
											? { fontSize: '12.5px', lineHeight: '1.75', flex: '1 1 auto', minWidth: 0, cursor: 'pointer', whiteSpace: 'pre-wrap' }
											: {
												fontSize: '12.5px', lineHeight: '1.75', flex: '1 1 auto', minWidth: 0, cursor: 'pointer',
												display: '-webkit-box', WebkitLineClamp: 12, WebkitBoxOrient: 'vertical', overflow: 'hidden'
											},
										title: expanded === it.id ? '点击收起' : '点击展开全文',
										onClick: () => setExpanded(expanded === it.id ? null : it.id)
									}, it.text)),
								// 参考图缩略图（最多 5 张，点开看大图）
								(it.images && it.images.length)
									? h('div', { style: { display: 'flex', gap: '5px', marginTop: '8px', flexWrap: 'wrap' } },
										it.images.map((img, k) => h('img', {
											key: 'ci' + k,
											// 两个坑（2026-11-21 修）：
											// ① asset 路由的参数名是 p，不是 path —— 写错就 404，图显示成裂图
											// ② 库里存的是绝对路径（C:\data\test\materials\inbox\x.png），
											//    路由只接受 workspace 相对路径，绝对路径会被 resolve 后判 403
											src: img.path ? ('/api/workbench/asset?p=' + encodeURIComponent(relToWorkspace(img.path))) : img.dataUrl,
											alt: '',
											title: img.name || '',
											loading: 'lazy',
											style: { width: '52px', height: '52px', objectFit: 'cover', borderRadius: '6px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 18%, transparent)', cursor: 'zoom-in' },
											onClick: () => props.onZoom && props.onZoom(img)
										})))
									: null,
								// 灵感来源（只显示一篇）
								it.source
									? h('div', {
										style: { display: 'flex', gap: '6px', alignItems: 'center', marginTop: '7px', fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', minWidth: 0 }
									},
										h('span', { style: Object.assign({}, S.tag, { flex: '0 0 auto' }) },
											it.source.platform === 'xhs' ? '小红书' : '公众号'),
										it.source.url
											? h('a', {
												href: it.source.url, target: '_blank', rel: 'noreferrer noopener',
												style: { color: '#0b6bcb', textDecoration: 'none', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
												title: it.source.title
											}, '来源：' + (it.source.title || '（无标题）'))
											: h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 } },
												'来源：' + (it.source.title || '（无标题）')))
									: null,
								// 元信息行：已出选题数 + 时间
								h('div', { style: { display: 'flex', gap: '7px', alignItems: 'center', marginTop: '8px', flexWrap: 'wrap' } },
									(it.topicIds && it.topicIds.length)
										? h('span', { style: Object.assign({}, S.tag, { color: '#1a7f37', borderColor: 'color-mix(in srgb, #1a7f37 40%, transparent)' }) },
											'已出选题 ' + it.topicIds.length + ' 个')
										: null,
									h('span', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)', marginLeft: 'auto' } },
										String(it.created_at || '').slice(5, 16))),
								// 操作行：4 列布局里一行塞三个按钮会挤成两行，
								// 所以按钮独立成行并沉底（marginTop:auto），同一行卡片按钮对齐。
								h('div', { style: { display: 'flex', gap: '6px', alignItems: 'center', marginTop: 'auto', paddingTop: '8px', flexWrap: 'wrap' } },
									h('button', {
										style: Object.assign({}, S.mini, { flex: '1 1 auto', minWidth: '64px', background: '#0b6bcb', color: '#fff', borderColor: '#0b6bcb', fontWeight: 650 }),
										type: 'button', disabled: !!props.busy,
										title: '按这条灵感生成选题方案',
										onClick: () => props.onMakeTopic(it)
									}, '生成选题'),
									h('button', {
										style: Object.assign({}, S.mini, { flex: '0 0 auto' }), type: 'button',
										onClick: () => props.onSet(it, it.status === 'dropped' ? 'inbox' : 'dropped')
									}, it.status === 'dropped' ? '恢复' : '弃用'),
									h('button', {
										style: Object.assign({}, S.mini, { flex: '0 0 auto' }), type: 'button',
										onClick: () => { if (window.confirm('删掉这条笔记？')) props.onRemove(it) }
									}, '删除')))))),
						// ── 翻页（2026-11-21 加）──
						// 只要筛出结果就显示，不藏到「超过一页」才出现：单页时按钮禁用，
						// 它常驻右栏底部（不在滚动区里），翻页不用先滚到底；单页时按钮禁用，
						// 但它同时是「共几条 / 在第几页」的落脚点，藏着反而像没做分页。
						filtered.length > 0
							? h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center',
								justifyContent: 'center', marginTop: 0, paddingTop: '12px',
								borderTop: '1px solid color-mix(in srgb, #0b6bcb 16%, transparent)',
								flex: '0 0 auto' } },
								h('button', {
									type: 'button', disabled: cur <= 0,
									onClick: () => setPage(Math.max(0, cur - 1)),
									style: Object.assign({}, S.mini, { flex: '0 0 auto',
										opacity: cur <= 0 ? 0.4 : 1,
										cursor: cur <= 0 ? 'default' : 'pointer' })
								}, '‹ 上一页'),
								h('span', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)',
									minWidth: '150px', textAlign: 'center' } },
								'第 ' + (cur + 1) + ' / ' + pageCount + ' 页 · 共 ' + filtered.length + ' 条'),
								h('button', {
									type: 'button', disabled: cur >= pageCount - 1,
									onClick: () => setPage(Math.min(pageCount - 1, cur + 1)),
									style: Object.assign({}, S.mini, { flex: '0 0 auto',
										opacity: cur >= pageCount - 1 ? 0.4 : 1,
										cursor: cur >= pageCount - 1 ? 'default' : 'pointer' })
								}, '下一页 ›'))
						: null,
			)))
		}

		// ── 对标账号（2026-11-21 加，2026-11-22 改版）─────────────────
		//
		// 两条用途共用一份账号登记：
		//   ① 二创：采文章 → 换角度重写 → 选题
		//   ② 蒸溜：攒够样本 → 抽风格 → 风格库
		//
		// 界面分两层（2026-11-22 改）：
		//   列表页 —— 卡片墙 + 筛选，只负责「找到那个号」；
		//   详情页 —— 点【查看详情】整页切过去，账号信息 + 文章列表 + 全部操作。
		//
		// 原来是左列表右详情的两栏。账号少的时候右边常驻一大块空白，
		// 而且「采集 / 蒸溜 / 删除」这些低频操作为了够得着，把列表挤得很窄。
		// 拆成两层后，列表能铺满宽度做卡片墙，操作都收进详情页。
		const BENCH_PLATFORM = { gzh: '公众号', xhs: '小红书', douyin: '抖音', toutiao: '头条' }
		const BENCH_ART_STATUS = { new: '待处理', analyzed: '已出选题', distilled: '已蒸溜', dropped: '已弃用' }
		const DISTILL_MIN = 20

		function BenchAccountLibrary(props) {
		const accounts = props.accounts || []
		const articles = props.articles || []
		// selId 非空 = 在详情页，null = 在列表页。一个状态切换两层视图。
		const [selId, setSelId] = React.useState(null)
		const [adding, setAdding] = React.useState(false)
		const [form, setForm] = React.useState({ name: '', accountId: '', platform: 'gzh', track: '', isSelf: false })
		const [busy, setBusy] = React.useState(false)
		// 筛选：输入框改的是草稿，点【搜索】才落到 applied 上。
		// 边打边筛在账号多时列表会跳，而且和「搜索」按钮的存在自相矛盾。
		const [qTrack, setQTrack] = React.useState('')
		const [qName, setQName] = React.useState('')
		const [applied, setApplied] = React.useState({ track: '', name: '' })
		// 采集（2026-11-22 加）：搜索 → 候选 → 选中 → 保存，四段状态。
		// 候选留在界面上而不是搜完直接入库，见 addForm 里的注释。
		const [lookName, setLookName] = React.useState('')
		const [looking, setLooking] = React.useState(false)
		const [cands, setCands] = React.useState([])
		const [lookErr, setLookErr] = React.useState('')
		const [picked, setPicked] = React.useState(null)
		const [looked, setLooked] = React.useState(false)
		// 按文章链接认号（2026-11-22 加）：链接输入、认号中、
		// 认出的账号信息、顺带取回的这篇正文（保存账号时一起入库）。
		// 正文单独存一份是因为它不属于 form（form 要直接发给保存接口）。
		const [urlInput, setUrlInput] = React.useState('')
		const [urlBusy, setUrlBusy] = React.useState(false)
		const [urlInfo, setUrlInfo] = React.useState(null)
		const [urlArt, setUrlArt] = React.useState(null)

		const sel = accounts.find((a) => a.id === selId) || null
		const mine = sel ? articles.filter((a) => a.account_id === sel.id) : []
		// 能拿去蒸溜的文章：疑似贴图的排除掉（文字只是壳，撑不起风格样本）。
		// 列表照旧显示全部 —— 标记归标记，藏起来就没法判断了。
		const usable = mine.filter((a) => !a.isImagePost)

		// 赛道下拉直接用系统内置词表（TRACK_GROUPS，5 个一级 / 15 个二级垂类），
		// 不再从现有账号里收。账号的 track 现在由下拉选出，取值一定在内置词表里；
		// 从数据里收会让「一个账号都没建」时下拉是空的，用户没法按赛道筛。

		const shown = accounts.filter((a) => {
			if (applied.track && a.track !== applied.track) return false
			if (applied.name && String(a.name || '').toLowerCase().indexOf(String(applied.name).toLowerCase()) < 0) return false
			return true
		})

		const F = {
			label: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' },
			input: {
			padding: '8px 10px', borderRadius: '8px', fontSize: '12.5px',
			border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)',
			background: 'var(--dsw-alias-bg-layer-1)', color: 'inherit',
			fontFamily: 'inherit', width: '100%', boxSizing: 'border-box'
			}
		}

		// 搜索候选：只查不存。
		// 为什么不「取第一条直接保存」：公众号重名太常见，搜「洞见」前三条是
		// 洞见 / 枣庄洞见 / 洞见资本，猜错就把别人的号登记成对标对象，
		// 之后采文章、蒸溜风格全是错的。所以必须让人看见头像和认证再点头。
		const lookUp = async () => {
			const nm = String(lookName || '').trim()
			if (!nm) { props.onToast && props.onToast('先填账号名'); return }
			setLooking(true); setLookErr(''); setCands([]); setPicked(null); setLooked(false)
			try {
			const r = await props.onLookup(nm)
			const items = (r && r.items) || []
			setCands(items)
			setLooked(true)
			if (!items.length) {
				// 搜不到就把上游的原话透出来（redfox 会说明「账号库内不存在，请前往…收费入库」），
				// 让用户知道是对方库里没有，而不是自己名字打错。
				setLookErr('没搜到「' + nm + '」。redfox 的账号库里没有这个号 —— 换个更完整的名字再搜，'
					+ '或者用下面的「手动填」。')
			}
			} catch (err) {
			setLookErr(String((err && err.message) || err))
			setLooked(true)
			} finally { setLooking(false) }
		}

		// 按一篇文章链接认账号。
		//
		// 为什么要这条：上面那个按名字搜是模糊匹配 —— 搜「洞见」会一起返回
		// 枣庄洞见 / 洞见资本 / 洞见叔，名字打不全就认错号，而认错号的代价是
		// 之后采的文章、蒸溜出的风格全是别人的。文章链接是硬标识：
		// 一条链接只可能属于一个号，redfox 会直接告诉我们它是谁。
		//
		// 这个接口还会顺带把这篇正文返回来（已经扣过积分了），
		// 所以保存账号时把它一起入库，不白打这一次调用。
		const byUrl = async () => {
			const u = String(urlInput || '').trim()
			if (!u) { props.onToast && props.onToast('先粘一条文章链接'); return }
			if (u.indexOf('mp.weixin.qq.com') < 0) {
				// 本地先拦：redfox 对非公众号链接会先扣积分再报错。
				setLookErr('只支持公众号文章链接（mp.weixin.qq.com/…）。')
				return
			}
			setUrlBusy(true); setLookErr(''); setCands([]); setPicked(null); setLooked(false)
			setUrlInfo(null); setUrlArt(null)
			try {
				const r = await props.onLookupByUrl(u)
				const acc = (r && r.account) || null
				const item = (r && r.item) || null
				if (!acc || !String(acc.name || '').trim()) {
					throw new Error('没认出这篇属于哪个号（redfox 没给账号名），改用上面按名字搜。')
				}
				fillAccount(acc)
				setPicked(acc.accountId || null)
				// 把认出的号塞进 cands，借 candCard 把头像 / 微信号 / 认证 / 简介
				// 画出来 —— 认号只是机器的判断，人得能看一眼核对。
				// 不显示的话上面那一句「已认出」就是空口承诺。
				setCands([acc])
				// 正文没拿到就别提「顺带取到正文」—— 提了就是说假话。
				if (item && item.body) setUrlArt(item)
				setUrlInfo({
					name: acc.name,
					title: (item && item.body && item.title) || '',
					notes: (r && r.notes) || []
				})
			} catch (err) {
				setLookErr(String((err && err.message) || err))
			} finally { setUrlBusy(false) }
		}

		// 把一个账号的采集资料填进 form。
		// 两个来源（按名字搜出来的候选 / 按文章链接认出的账号）
		// 字段形状一样，所以合用一个映射 —— 写两遍迟早改一边忘一边。
		const fillAccount = (c) => {
			setForm((prev) => Object.assign({}, prev, {
			name: c.name || '',
			accountId: c.accountId || '',
			platform: c.platform || 'gzh',
			avatar: c.avatar || '',
			desc: c.desc || '',
			verify: c.verify || '',
			province: c.province || '',
			city: c.city || '',
			apiType: c.apiType || '',
			rfIndex: c.index || 0,
			tags: c.tags || [],
			qrcode: c.qrcode || '',
			lastPublishAt: c.lastPublishAt || ''
			}))
		}

		const pickCandidate = (c) => {
			setPicked(c.accountId)
			fillAccount(c)
		}

		const emptyForm = () => ({
			name: '', accountId: '', platform: 'gzh', track: '', isSelf: false,
			avatar: '', desc: '', verify: '', province: '', city: '',
			apiType: '', rfIndex: 0, tags: [], qrcode: '', lastPublishAt: ''
		})

		const resetLook = () => {
			setCands([]); setPicked(null); setLookName(''); setLooked(false); setLookErr('')
			setUrlInput(''); setUrlInfo(null); setUrlArt(null)
			setForm(emptyForm())
		}

		// 从卡片上点「采集资料 / 更新资料」：把账号名填进搜索框，直接搜。
		// 已经存过的号按 account_id 自动选中 —— 用户点「更新」就是想更新这一个，
		// 再让他在候选里翻一遍找自己刚点的那个号，是多余动作。
		// 但只自动选中**账号 ID 对得上**的那条；对不上就不选，宁可让他自己挑。
		const startLookup = (a) => {
			setAdding(true)
			setLookName(a.name || '')
			setCands([]); setPicked(null); setLookErr(''); setLooked(false)
			// 用库里已有的值打底，不是空表单：万一这次搜不到（redfox 库里没这个号），
			// 用户直接点保存时 form 里还带着上次采到的头像/简介，
			// 否则这些字段会以「空字符串」写回去，把已采资料抹掉。
			setForm(Object.assign(emptyForm(), {
			name: a.name || '', accountId: a.account_id || '', platform: a.platform || 'gzh',
			track: a.track || '', isSelf: !!a.isSelf,
			avatar: a.avatar || '', desc: a.desc || '', verify: a.verify || '',
			province: a.province || '', city: a.city || '', apiType: a.api_type || '',
			rfIndex: a.rf_index || 0, tags: a.tags || [],
			qrcode: a.qrcode || '', lastPublishAt: a.last_publish_at || ''
			}))
			const nm = String(a.name || '').trim()
			if (!nm) return
			setLooking(true)
			props.onLookup(nm).then((r) => {
			const items = (r && r.items) || []
			setCands(items)
			setLooked(true)
			const same = a.account_id
				? items.find((c) => String(c.accountId) === String(a.account_id))
				: null
			if (same) pickCandidate(same)
			else if (!items.length) {
				setLookErr('没搜到「' + nm + '」。redfox 的账号库里没有这个号 —— 库里原有的资料不会丢，'
					+ '改完想改的直接保存即可。')
			}
			}).catch((err) => {
			setLookErr(String((err && err.message) || err))
			setLooked(true)
			}).then(() => setLooking(false), () => setLooking(false))
		}

		const save = async () => {
			if (!String(form.name).trim()) { props.onToast && props.onToast('账号名必填'); return }
			// 已经登记过的号，保存前先问一句：可能是想更新资料，也可能是存重了。
			// 静默覆盖会把用户改过的赛道、备注冲掉。
			const dup = accounts.find((a) => String(a.name) === String(form.name).trim())
			if (dup) {
			const go = window.confirm('库里已经有「' + dup.name + '」了。\n\n'
				+ '确定 → 用这次采到的资料更新它（赛道和备注保持原样，只更新采集到的资料）\n'
				+ '取消 → 不改，回去改个名字再存')
			if (!go) return
			}
			setBusy(true)
			try {
			// 碰撞更新时，form 里没填的 track 不该把库里已有的赛道冲成空。
			// 只有用户这次真选了赛道才覆盖；没选就沿用原来的。
			const body = dup
				? Object.assign({}, form, { id: dup.id, track: String(form.track || '').trim() || dup.track || '' })
				: form
			const saved = await props.onSaveAccount(body)
			// 按链接认号时正文已经拿回来了（同一次调用已付过费），
			// 保存账号后顺手存进库 —— 不存等于白打一次调用。
			// 入库失败不能让账号也跟着算失败：账号已经存好了，得分开说。
			if (urlArt && saved && saved.id) {
				try {
					await props.onSaveArticle({ id: saved.id }, urlArt)
					// 入库会改账号的「已采文章」计数，列表得重读一次才看得见。
					if (props.onReload) await props.onReload()
					props.onToast && props.onToast('账号已保存，这篇也入库了')
				} catch (err) {
					props.onToast && props.onToast('账号已保存，但这篇入库失败：'
						+ String((err && err.message) || err))
				}
			}
			setAdding(false)
			resetLook()
			} catch (err) {
			props.onToast && props.onToast('保存失败：' + String((err && err.message) || err))
			} finally { setBusy(false) }
		}

		// 卡片和详情页共用同一组「标签 / 值」。抽出来是因为两边都要画，
		// 内联写两遍迟早改一边忘一边。
		//
		// 采集来的资料有没有：有才画那几格，没采过就老实少几格。
		// 空字符串和 null 都当「没有」—— 采集接口对省份这类字段经常返回 null。
		const has = (v) => v !== null && v !== undefined && String(v).trim() !== ''

		// ── 从 redfox 采集文章（2026-11-22 加，同日改成弹窗 + 双入口）──
		// 为什么改成弹窗：之前就在详情页里就地展开，入口按钮写着「采集文章」，
		// 点一下就开拉接口扣积分；手滑点第二次又是一轮。弹窗把「看」和「花钱」
		// 分成两步 —— 打开只是看，真要扣积分得在弹窗里再点一次【采集选中】。
		//
		// 两个入口：
		//   ① 按账号 —— 列这个号的文章，可限定发布时间范围、可真分页，勾几篇采几篇；
		//   ② 按链接 —— 手上只有一篇转来的文章链接时用，直接取这一篇。
		const [artOpen, setArtOpen] = React.useState(false)
		const [artMode, setArtMode] = React.useState('account')
		const [artList, setArtList] = React.useState([])
		const [artTotal, setArtTotal] = React.useState(0)
		const [artHasMore, setArtHasMore] = React.useState(false)
		const [artOffset, setArtOffset] = React.useState(0)
		const [artLoading, setArtLoading] = React.useState(false)
		const [artErr, setArtErr] = React.useState('')
		const [artPicked, setArtPicked] = React.useState([])
		const [artBusy, setArtBusy] = React.useState(false)
		const [artProg, setArtProg] = React.useState({ done: 0, total: 0 })
		const [artReport, setArtReport] = React.useState(null)
		// 发布时间范围：输入框里的值（artStart/artEnd）和已生效的值（artRange）分开。
		// 为什么分开：改一次日期就重拉一页 = 扣一次积分。合成一个状态的话，
		// 选起始日扣一次、选结束日又扣一次，还没看完就先花两次钱。
		// 所以输入框只改字，点【列这段时间】才真正查。
		const [artStart, setArtStart] = React.useState('')
		const [artEnd, setArtEnd] = React.useState('')
		const [artRange, setArtRange] = React.useState({ start: '', end: '' })
		// 按链接采集：粘贴框 + 单独一份结果，不和账号列表混在一起。
		const [artUrl, setArtUrl] = React.useState('')
		const [artUrlReport, setArtUrlReport] = React.useState(null)
		// 这次会话里刚采进来的 url。和 props.articles 合起来就是「已采」全集，
		// 用来在列表里打标记 —— 每调一次 redfox 都扣积分，重复采是白花钱。
		const [artDone, setArtDone] = React.useState([])
		// 列表缓存：key = 账号 + 范围 + 偏移。每次 queryWorkList 都扣积分，
		// 关掉弹窗再打开、翻回已看过的页，不该再扣一次。
		// 只放内存、不落 localStorage：上游会发新文章，长期缓存会让新文永远看不见。
		const [artCache, setArtCache] = React.useState({})
		// 已采文章列表的页码。纯本地数据、不调接口，所以不用缓存也不用确认。
		// 采多了以后（一个号上百篇）一口气全铺下来根本没法看。
		const [minePage, setMinePage] = React.useState(0)

		// 上游固定 20 条一页，翻页也只能按 20 走。写成一个常量，
		// 免得「上一页」「下一页」和缓存键各算各的。
		const PAGE = 20

		const artKey = (x) => String(x.url || '').trim() || x.workUuid || x.title

		// 已采过的 url：库里已有的（props.articles）+ 这次会话刚存的。
		// 只用来打标记、并让「全选本页」跳过它们；不硬拦 —— 想强制刷新某篇正文
		// 仍然可以手动勾，但界面会明说这一勾要再扣一次积分。
		const artHad = {}
		mine.forEach((a) => { const u = String(a.url || '').trim(); if (u) artHad[u] = true })
		artDone.forEach((u) => { artHad[u] = true })
		const isHad = (x) => !!artHad[String(x.url || '').trim()]
		// 按链接采集前先查一遍本地：库里已有就明说，别默默又扣一次积分。
		const artUrlClean = String(artUrl || '').trim()
		const artUrlHad = !!artUrlClean && !!artHad[artUrlClean]
		// 不是公众号链接就别让点：点了也是白跑一趟，还会先把积分扣掉。
		const artUrlNotWx = !!artUrlClean && !/mp\.weixin\.qq\.com/.test(artUrlClean)

		const toggleArt = (x) => {
			const k = artKey(x)
			setArtPicked((prev) => prev.some((y) => artKey(y) === k)
				? prev.filter((y) => artKey(y) !== k)
				: prev.concat([x]))
		}

		// 拉一页列表。**先查缓存** —— 每调一次 queryWorkList 都扣积分，
		// 关掉再打开、翻回上一页都不该重复付费。
		// 分页是真分页：换页整页替换，不做「往下追加」。
		// 追加式会让人以为「一共就这些」，也没法回上一页对照。
		const loadArticles = async (acc, offset, range) => {
			const off = offset || 0
			const rg = range || artRange
			const st = rg.start || ''
			const en = rg.end || ''
			const ck = [String(acc.account_id || acc.id), st || '-', en || '-', off].join(':')
			const hit = artCache[ck]
			const apply = (r) => {
				setArtList((r && r.items) || [])
				setArtTotal(Number(r && r.total) || 0)
				setArtHasMore(!!(r && r.hasMore))
				setArtOffset(off)
			}
			if (hit) { apply(hit); setArtErr(''); return }
			setArtLoading(true)
			setArtErr('')
			try {
				const r = await props.onListArticles(acc, off, { start: st, end: en })
				apply(r)
				setArtCache((prev) => Object.assign({}, prev, { [ck]: r }))
			} catch (err) {
				setArtErr(String((err && err.message) || err))
			} finally {
				setArtLoading(false)
			}
		}

		const openArticles = (acc) => {
			// 打开只是「看」：最多拉一页列表（扣 1 次积分），绝不采正文。
			if (artOpen) return
			setArtOpen(true)
			setArtPicked([])
			setArtReport(null)
			setArtUrlReport(null)
			setArtErr('')
			setArtProg({ done: 0, total: 0 })
			if (acc && (acc.account_id || acc.id)) loadArticles(acc, 0)
		}

		const closeArticles = () => {
			// 采集中不许关：关了就看不到哪几篇失败了，而失败的那几次已经扣过积分。
			if (artBusy) return
			setArtOpen(false)
			setArtPicked([])
			setArtErr('')
			setArtReport(null)
			setArtUrlReport(null)
			// 列表和缓存留着：再打开同一页不该再扣一次积分。
		}

		// 换时间段 = 从第一页重新列。不自动触发：日期改一个字符就扣一次积分，
		// 选起始日和选结束日会各扣一次，纯粹白花钱。点按钮才查。
		const applyRange = (next) => {
			const rg = { start: (next && next.start) || '', end: (next && next.end) || '' }
			setArtStart(rg.start)
			setArtEnd(rg.end)
			setArtRange(rg)
			setArtPicked([])
			setArtList([])
			setArtOffset(0)
			if (sel && (sel.account_id || sel.id)) loadArticles(sel, 0, rg)
		}

		// 最近 N 天：本地算日期，不调接口。上游最早只到 2026-04-01，再往前查是空。
		const dayStr = (d) => {
			const p2 = (n) => (n < 10 ? '0' + n : String(n))
			return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate())
		}
		const lastDays = (n) => {
			const end = new Date()
			const start = new Date(end.getTime() - (n - 1) * 86400000)
			return { start: dayStr(start), end: dayStr(end) }
		}

		// 逐篇取正文 → 入库。串行，不并发：
		// 并发打同一个上游容易被限流，而且串行才能给出「第 3/8 篇」这种真进度。
		// **每篇都是一次扣积分的调用**，所以：
		//   · 已采过的默认不进选择（全选本页会跳过）；
		//   · 同一批里重复的只取一次；
		//   · 取失败不重试（重试就是再扣一次），记进失败清单让人自己决定。
		const fetchPicked = async (acc) => {
			if (!artPicked.length || artBusy) return
			const uniq = []
			const seen = {}
			artPicked.forEach((x) => {
				const k = artKey(x)
				if (seen[k]) return
				seen[k] = true
				uniq.push(x)
			})
			setArtBusy(true)
			setArtReport(null)
			const okList = []
			const badList = []
			const savedUrls = []
			// 疑似贴图的单独记一笔：它们**入库了**（积分已经花掉，丢掉是白花），
			// 只是蒸溜时会跳过。报告里说明，免得用户以为漏采了。
			const imgList = []
			setArtProg({ done: 0, total: uniq.length })
			for (let i = 0; i < uniq.length; i++) {
				const it = uniq[i]
				try {
					const r = await props.onFetchArticle(it.workUuid)
					const a = (r && r.item) || {}
					if (!a.body) throw new Error('redfox 没给正文')
					await props.onSaveArticle(acc, a)
					okList.push(a.title || it.title)
					if (a.isImagePost) imgList.push(a.title || it.title)
					const u = String(a.url || it.url || '').trim()
					if (u) savedUrls.push(u)
				} catch (err) {
					badList.push((it.title || '（无标题）') + ' —— ' + String((err && err.message) || err))
				}
				setArtProg({ done: i + 1, total: uniq.length })
			}
			if (savedUrls.length) setArtDone((prev) => prev.concat(savedUrls))
			setArtBusy(false)
			setArtReport({
				ok: okList, bad: badList, img: imgList,
				skipped: artPicked.length - uniq.length
			})
			setArtPicked([])
			// 采完让外面重载一次：否则「文章 N」要等下次进页面才变，
			// 看起来像没采进去，人就又点一遍 —— 那是真的多花钱。
			if (savedUrls.length && props.onReload) {
				try { await props.onReload() } catch (err) { /* 重载失败不影响已入库的结果 */ }
			}
		}

		// 按链接采一篇。**一次就是一次扣积分**（实测 10.4 秒/篇，比按 uuid 慢，
		// 它要现场抓页面）。所以库里已有的时候要先问一遍，别默默再花一次。
		const fetchByUrl = async (acc) => {
			const u = String(artUrl || '').trim()
			if (!u || artBusy) return
			if (!/mp\.weixin\.qq\.com/.test(u)) {
				setArtUrlReport({ ok: '', bad: '只支持公众号文章链接（mp.weixin.qq.com）' })
				return
			}
			if (artHad[u] && !window.confirm('这篇已经在库里了。\n重新采集会再扣一次积分，正文按新的覆盖。确定重采？')) return
			setArtBusy(true)
			setArtUrlReport(null)
			setArtProg({ done: 0, total: 1 })
			try {
				const r = await props.onFetchArticleByUrl(u)
				const a = (r && r.item) || {}
				if (!a.body) throw new Error('redfox 没给正文')
				await props.onSaveArticle(acc, a)
				const saved = String(a.url || u).trim()
				if (saved) setArtDone((prev) => prev.concat([saved]))
				setArtUrlReport({ ok: (a.title || saved), bad: '' })
				setArtUrl('')
				if (props.onReload) { try { await props.onReload() } catch (err) { /* 同上 */ } }
			} catch (err) {
				setArtUrlReport({ ok: '', bad: String((err && err.message) || err) })
			}
			setArtProg({ done: 1, total: 1 })
			setArtBusy(false)
		}

		const num0 = (v) => {
			const n = Number(v)
			if (!n) return ''
			return n >= 100000 ? Math.round(n / 10000) + '万' : (n >= 10000 ? (n / 10000).toFixed(1) + '万' : String(n))
		}

		const artRow = (x) => {
			const k = artKey(x)
			const on = artPicked.some((y) => artKey(y) === k)
			// 已采过的：打灰、勾选框画成「已入库」的样子，并默认不进选择。
			// 仍可点 —— 有时就是想强制刷新一篇的正文，但界面要明说这一勾要再花一次积分。
			const had = isHad(x)
			// 发布时间给到分钟：上游是「2026-11-21 20:20:00」，只留日期会看不出
			// 同一天发的好几篇谁先谁后，而挑样本时「最近发的」往往是关键判断。
			const when = String(x.publishedAt || '').trim()
			return h('div', {
				key: 'pick' + k,
				onClick: () => toggleArt(x),
				title: had ? '这篇已经在库里了。再勾一次 = 重新取正文，会再扣一次积分' : '',
				style: {
					display: 'flex', gap: '9px', alignItems: 'flex-start', cursor: 'pointer',
					padding: '8px 10px', borderRadius: '8px',
					border: '1px solid ' + (on ? '#0b6bcb' : 'color-mix(in srgb, var(--dsw-alias-label-primary) 14%, transparent)'),
					background: on ? 'color-mix(in srgb, #0b6bcb 7%, transparent)' : 'transparent',
					opacity: had && !on ? 0.62 : 1
				}
			},
				h('div', {
					style: {
						flex: '0 0 15px', height: '15px', marginTop: '2px', borderRadius: '4px',
						border: '1px solid ' + (on ? '#0b6bcb' : (had ? 'transparent' : 'color-mix(in srgb, var(--dsw-alias-label-primary) 34%, transparent)')),
						background: on ? '#0b6bcb' : (had ? '#1a7f37' : 'transparent'),
						color: '#fff', fontSize: '10px', lineHeight: '15px', textAlign: 'center'
					}
				}, on ? '✓' : (had ? '✓' : '')),
				h('div', { style: { minWidth: 0, flex: '1 1 auto' } },
					h('div', { style: { fontSize: '12.5px', fontWeight: 620, lineHeight: 1.5, wordBreak: 'break-word' } }, x.title),
					h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '3px', fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' } },
						had ? h('span', { style: { color: '#1a7f37', fontWeight: 620 } }, '已入库') : null,
						when ? h('span', {}, when.slice(0, 16)) : null,
						num0(x.readCount) ? h('span', {}, '阅读 ' + num0(x.readCount)) : null,
						num0(x.likeCount) ? h('span', {}, '赞 ' + num0(x.likeCount)) : null)))
		}

		// 只列库里真有的字段：没有「参考日更新频率」这类东西，补上去就是假数据。
		// 采集来的（地区 / 认证 / 最近发文）是 redfox 给的原文，不加工、不推断。
		const pairsOf = (a) => {
			const rows = [
			['平台', BENCH_PLATFORM[a.platform] || a.platform || '—'],
			['已采文章', (a.article_count || 0) + ' 篇'],
			['最近采集', a.last_crawl_at ? String(a.last_crawl_at).slice(0, 10) : '未采集'],
			['账号类型', a.isSelf ? '自有 / 有授权' : '他人']
			]
			// 采集字段只在采过时出现。旧账号（手填的）本来就没有这些，硬画一排「—」反而像坏了。
			if (has(a.last_publish_at)) rows.push(['最近发文', String(a.last_publish_at).slice(0, 10)])
			// redfox 自己的分类（人文资讯 / 文摘精选…）。它不是我们的赛道词表，
			// 所以单独一行标「redfox 分类」，别让人误以为这就是赛道。
			if (has(a.api_type)) rows.push(['redfox 分类', a.api_type])
			if (has(a.city) || has(a.province)) {
				// 直辖市 province 和 city 都是「北京市」，拼起来会变成「北京市 北京市」—— 去重。
				const where = [a.province, a.city].filter(has)
				rows.push(['地区', where.filter((v, k) => where.indexOf(v) === k).join(' ')])
			}
			if (a.rf_index) rows.push(['redfox 指数', Number(a.rf_index).toFixed(1)])
			return rows
		}
		const pairGrid = (a, small) => h('div', {
			style: {
			display: 'grid', gridTemplateColumns: '1fr 1fr',
			gap: small ? '11px 12px' : '14px 18px',
			marginTop: small ? '11px' : '14px'
			}
		}, pairsOf(a).map(([k, v]) => h('div', { key: 'p' + k },
			h('div', { style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', marginBottom: '3px' } }, k),
			h('div', { style: { fontSize: small ? '12px' : '12.5px', fontWeight: 550 } }, v))))

		// 单篇文章卡片。抽成函数是为了不再深嵌套 ——
		// 内联写的时候括号要套 7 层，数错过两次。
		const articleCard = (a) => h('div', {
			key: 'art' + a.id,
			style: { border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', borderRadius: '9px', padding: '10px 12px' }
		},
			h('div', { style: { fontSize: '12.5px', fontWeight: 600, lineHeight: 1.5 } }, a.title),
			h('div', { style: { display: 'flex', gap: '7px', alignItems: 'center', marginTop: '7px', flexWrap: 'wrap' } },
			h('span', { style: S.tag }, BENCH_ART_STATUS[a.status] || a.status),
			// 疑似贴图：干货全在图里、文字只是个壳，蒸溜时会被排除。
			// 只打标记不拦入库 —— 取正文的积分已经花掉了，
			// 而且用户可能就想看看那篇图，所以留在列表里让他自己判断。
			a.isImagePost
				? h('span', {
					style: Object.assign({}, S.tag, { color: '#b54708', borderColor: '#b54708' }),
					title: '正文很短且指向图片（「如下图」之类），干货大概都在图里。蒸溜会跳过这篇。'
				}, '疑似贴图')
				: null,
			a.word_count ? h('span', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' } }, a.word_count + ' 字') : null,
			// 阅读数：null 是「上游没给这个数」，不是 0。别显示「阅读 0」骗人。
			(a.readCount === null || a.readCount === undefined)
				? null
				: h('span', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' } }, '阅读 ' + num0(a.readCount)),
			a.published_at ? h('span', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' } }, String(a.published_at).slice(0, 16)) : null,
			(a.topicIds && a.topicIds.length)
				? h('span', { style: Object.assign({}, S.tag, { color: '#1a7f37' }) }, '二创 ' + a.topicIds.length + ' 个')
				: null,
			h('button', {
				style: Object.assign({}, S.mini, { marginLeft: 'auto' }), type: 'button',
				disabled: !!props.busy,
				title: '按这篇换角度生成二创选题',
				onClick: () => props.onRemix(a)
			}, '二创选题'),
			// 【去创作】（2026-11-28 加）：跳过选题，带这篇正文直接进创作台。
			// 和首页对标监测那条 writeFromBench 是同一链路，字段转成它期望的样子。
			// 只给有正文的（body_md 空的话进创作台也是个空素材框）。
			(String(a.body_md || '').trim().length >= 200)
				? h('button', {
					style: Object.assign({}, S.mini, { color: '#fff', background: '#0b6bcb', borderColor: '#0b6bcb' }), type: 'button',
					title: '用这篇原文当素材，直接进创作台',
					onClick: () => {
						if (props.onWriteFromBench) {
							props.onWriteFromBench({
								id: a.id,
								accountId: a.account_id,
								accountName: (accounts.find((x) => x.id === a.account_id) || {}).name || '',
								title: a.title || '',
								url: a.url || '',
								publishedAt: a.published_at || '',
								body: a.body_md || '',
								words: a.word_count || 0
							})
						}
					}
				}, '去创作')
				: null,
			h('button', {
				style: S.mini, type: 'button',
				// 看全文 = 直接开浏览器跳原文，不再弹站内预览。
				// 站内预览只能看到正文纯文本，图、排版、评论区全没有 ——
				// 二创要判断「这篇值不值得拆」，得看原页面。
				// 没有 url（手填的旧数据）就不给点，别弹一个空标签页。
				disabled: !a.url,
				title: a.url ? ('在浏览器打开：' + a.url) : '这篇没有原文链接',
				onClick: () => { if (a.url) window.open(a.url, '_blank', 'noopener,noreferrer') }
			}, '看全文'),
			h('button', { style: S.mini, type: 'button', onClick: () => props.onRemoveArticle(a) }, '删除')))

		// ── 详情页 ──
		// 早返回放在所有 hooks 之后：上面 useState 都已声明，切视图不会打乱 hook 顺序。
		if (sel) {
			const detailSub = (sel.account_id ? (BENCH_PLATFORM[sel.platform] || '平台') + ' ID：' + sel.account_id + ' · ' : '')
			+ '已采 ' + mine.length + ' 篇'
			+ (mine.length > usable.length ? '（' + usable.length + ' 篇可蒸溜，' + (mine.length - usable.length) + ' 篇疑似贴图已排除）' : '')
			+ '。二创从单篇换角度；蒸溜要攒够 ' + DISTILL_MIN + ' 篇才抽得出风格。'

			const actionRow = h('div', {
			style: {
				display: 'flex', gap: '7px', marginTop: '15px', paddingTop: '13px',
				flexWrap: 'wrap', alignItems: 'center',
				borderTop: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 12%, transparent)'
			}
			},
			h('button', {
				style: Object.assign({}, S.mini, { background: '#0b6bcb', color: '#fff', borderColor: '#0b6bcb', fontWeight: 650 }),
				type: 'button', disabled: !!props.busy,
				title: '从 redfox 列出这个号的文章，勾几篇采集正文入库',
				onClick: () => openArticles(sel)
			}, '采集文章'),
			h('button', {
				style: S.mini, type: 'button',
				disabled: !!props.busy || usable.length < DISTILL_MIN,
				title: usable.length < DISTILL_MIN
				? ('蒸溜需要至少 ' + DISTILL_MIN + ' 篇可用样本（疑似贴图不算），当前 ' + usable.length + ' 篇')
				: '把这批文章蒸溜成一种写作风格，存进风格库',
				onClick: () => props.onDistill(sel)
			}, '蒸溜成风格'),
			usable.length < DISTILL_MIN
				? h('span', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' } },
				'蒸溜需 ≥' + DISTILL_MIN + ' 篇（差 ' + (DISTILL_MIN - usable.length) + ' 篇）'
				+ (mine.length > usable.length
					? '，已排除 ' + (mine.length - usable.length) + ' 篇疑似贴图' : ''))
				: null,
			h('button', {
				style: Object.assign({}, S.mini, { marginLeft: 'auto' }), type: 'button',
				onClick: () => {
				if (!window.confirm('删掉「' + sel.name + '」及其全部文章？')) return
				props.onRemoveAccount(sel)
				setSelId(null)
				}
			}, '删除账号'))

			// ── 详情页：一张紧凑卡（2026-11-22 改）──────────────
			// 原来是上下两张卡：简介卡（头像+简介+标签）一张，信息卡（7 项指标+按钮）
			// 一张。截图上两张卡加起来近 600px 高，而横向大半是空的 ——
			// 7 项指标挤在 2 列里排了 4 行，右边两列全空着，纯浪费。
			// 现在合成一张：头像+简介一行，指标横铺一行（自动按可用宽度分列），
			// 按钮一行。纵向从 ~600px 压到 ~200px，横向也不再空着。
			const detailCard = h('div', {
			style: {
				border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 18%, transparent)',
				borderRadius: '10px', padding: '14px 16px'
			}
			},
			// 头部：头像 + 认证/简介/标签/二维码。
			// 名字和赛道不在这儿重复 —— 上面 detailHead 的 h1 已经写了。
			h('div', { style: { display: 'flex', gap: '13px', alignItems: 'flex-start' } },
			sel.avatar
				? h('img', {
				src: sel.avatar, alt: '',
				style: { width: '52px', height: '52px', borderRadius: '10px', objectFit: 'cover', flex: '0 0 52px' }
				})
				: h('div', {
				style: {
					width: '52px', height: '52px', borderRadius: '10px', flex: '0 0 52px',
					display: 'flex', alignItems: 'center', justifyContent: 'center',
					background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 10%, transparent)',
					fontSize: '21px', fontWeight: 700
				}
				}, String(sel.name || '?').slice(0, 1)),
			h('div', { style: { minWidth: 0, flex: '1 1 auto' } },
			has(sel.verify) ? h('div', { style: { fontSize: '12px', fontWeight: 650, lineHeight: 1.6 } }, sel.verify) : null,
			has(sel.desc)
				? h('div', { style: { fontSize: '12.5px', color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.7, marginTop: has(sel.verify) ? '3px' : '0' } }, sel.desc)
				: null,
			// 标签和二维码同一行：两者都是「有就给、没有就省」的附属信息，
			// 各占一行纯属浪费纵向空间。
			((sel.tags && sel.tags.length) || has(sel.qrcode))
				? h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center', marginTop: '6px' } },
				(sel.tags || []).map((tg) => h('span', { key: 'tg' + tg, style: S.tag }, tg)),
				// 二维码只给入口，不内嵌大图 —— 详情页主角是文章列表。
				has(sel.qrcode)
					? h('a', {
						href: sel.qrcode, target: '_blank', rel: 'noreferrer',
						style: { fontSize: '11.5px', color: '#0b6bcb' }
					}, '看公众号二维码 ↗')
					: null)
				: null)),

			// 指标横铺：auto-fit 让 7 项按可用宽度自动决定几列 ——
			// 宽屏一行铺满，窄屏自己折行，不用写死列数。
			h('div', {
			style: {
				display: 'grid',
				gridTemplateColumns: 'repeat(auto-fit, minmax(112px, 1fr))',
				gap: '10px 16px', marginTop: '13px'
			}
			}, pairsOf(sel).map(([k, v]) => h('div', { key: 'p' + k },
			h('div', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)', marginBottom: '2px' } }, k),
			h('div', { style: { fontSize: '12.5px', fontWeight: 550 } }, v)))),

			actionRow)

		// ── 采集弹窗的三块内容：范围条 / 按账号 / 按链接 ──
		// 拆成独立变量而不是写成一个巨型三元：一是括号好核对，二是三块各自
		// 有十来行说明文字，混在一个表达式里改一次就要重新数一遍括号。
		// 本页「还没入库」的那些 —— 全选只针对它们。
		// 已入库的再取一遍就是白扣一次积分，所以不进全选范围。
		const freshPage = () => artList.filter((x) => !isHad(x))
		const freshAllPicked = () => {
			const f = freshPage()
			return f.length > 0 && f.every((x) => artPicked.some((y) => artKey(y) === artKey(x)))
		}

		const artRangeBar = h('div', {
			style: {
				border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 14%, transparent)',
				borderRadius: '9px', padding: '10px 12px',
				display: 'flex', flexDirection: 'column', gap: '8px'
			}
		},
			h('div', { style: { fontSize: '12px', fontWeight: 650 } }, '采集范围'),
			h('div', { style: { display: 'flex', gap: '7px', alignItems: 'center', flexWrap: 'wrap' } },
				h('span', { style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)' } }, '发布时间'),
				h('input', {
					type: 'date', value: artStart, disabled: artBusy,
					onChange: (e) => setArtStart(e.target.value),
					style: {
						border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 22%, transparent)',
						borderRadius: '6px', padding: '4px 7px', font: 'inherit',
						fontSize: '12px', background: 'transparent', color: 'inherit'
					}
				}),
				h('span', { style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)' } }, '至'),
				h('input', {
					type: 'date', value: artEnd, disabled: artBusy,
					onChange: (e) => setArtEnd(e.target.value),
					style: {
						border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 22%, transparent)',
						borderRadius: '6px', padding: '4px 7px', font: 'inherit',
						fontSize: '12px', background: 'transparent', color: 'inherit'
					}
				}),
				h('button', {
					type: 'button', disabled: artBusy || artLoading || !sel.account_id,
					style: S.mini,
					title: '按这个时间段重新列（会扣 1 次积分）',
					onClick: () => applyRange({ start: artStart, end: artEnd })
				}, '列这段时间')),
			h('div', { style: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' } },
				[['近 7 天', 7], ['近 30 天', 30], ['近 90 天', 90]].map(([lab, n]) => h('button', {
					key: 'lr' + n,
					type: 'button', disabled: artBusy || artLoading || !sel.account_id,
					style: S.mini,
					onClick: () => applyRange(lastDays(n))
				}, lab)),
				h('button', {
					type: 'button', disabled: artBusy || artLoading || !sel.account_id,
					style: S.mini,
					title: '不限定时间，列出这个号的全部文章',
					onClick: () => applyRange({ start: '', end: '' })
				}, '不限时间'),
				(artRange.start || artRange.end)
					? h('span', { style: { fontSize: '11px', color: '#1a7f37' } },
						'当前范围：' + (artRange.start || '最早') + ' ~ ' + (artRange.end || '最新'))
					: h('span', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' } },
						'当前：不限时间')))

		// 分页条。真翻页：换页整页替换，不做「往下追加」。
		// 追加式会让人以为「一共就这些」，也没法回上一页对照。
		const artPager = (artList.length || artOffset > 0) ? h('div', {
			style: { display: 'flex', gap: '7px', alignItems: 'center', flexWrap: 'wrap' }
		},
			h('button', {
				type: 'button', disabled: artBusy || artLoading || artOffset <= 0,
				style: S.mini,
				onClick: () => loadArticles(sel, Math.max(0, artOffset - PAGE))
			}, '← 上一页'),
			h('span', { style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)' } },
				'第 ' + (Math.floor(artOffset / PAGE) + 1) + ' 页'
				+ (artTotal ? ' / 共 ' + Math.ceil(artTotal / PAGE) + ' 页' : '')),
			h('button', {
				type: 'button', disabled: artBusy || artLoading || !artHasMore,
				style: S.mini,
				onClick: () => loadArticles(sel, artOffset + PAGE)
			}, artLoading ? '加载中…' : '下一页 →')) : null

		// 选中汇总 + 【采集选中】。把「将扣 N 次积分」写在这里，
		// 是因为这一下是真正花钱的动作，前面看的都不花。
		const artPayBar = artPicked.length ? h('div', {
			style: {
				display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap',
				padding: '9px 11px', borderRadius: '9px',
				background: 'color-mix(in srgb, #0b6bcb 7%, transparent)'
			}
		},
			h('div', { style: { fontSize: '12px', fontWeight: 650 } }, '已选 ' + artPicked.length + ' 篇'),
			h('div', { style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)' } },
				'将扣 ' + artPicked.length + ' 次积分'),
			h('button', {
				type: 'button', disabled: artBusy,
				style: {
					marginLeft: 'auto', padding: '7px 16px', borderRadius: '7px',
					fontSize: '12.5px', fontWeight: 650, border: 'none',
					cursor: artBusy ? 'default' : 'pointer', background: '#0b6bcb', color: '#fff'
				},
				onClick: () => fetchPicked(sel)
			}, artBusy ? ('采集中 ' + artProg.done + '/' + artProg.total) : '采集选中')) : null

		const artAccountPane = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
			// 说明：把「扣积分」写在最显眼处，别让人事后才发现。
			h('div', { style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.75 } },
				'每取一篇正文都要调一次 redfox、扣一次积分（约 3 秒/篇）。'
				+ '勾几篇就是几次，所以别全选 —— 蒸溜只需要同一类里写得好的那些样本。'
				+ '标着「已入库」的已经采过了，全选本页会自动跳过，不用再花钱。'),
			artRangeBar,
			artErr ? h('div', { style: { fontSize: '11.5px', color: '#b54708', lineHeight: 1.7 } }, artErr) : null,
			artLoading && !artList.length
				? h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' } }, '正在取文章列表…')
				: null,
			artList.length ? h('div', { style: { display: 'flex', alignItems: 'center', gap: '9px', flexWrap: 'wrap' } },
				h('div', { style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)' } },
					'共 ' + artTotal + ' 篇，第 ' + (Math.floor(artOffset / PAGE) + 1) + ' 页'
					+ '（' + (artOffset + 1) + '–' + (artOffset + artList.length) + '）'
					+ (artList.filter(isHad).length ? '，本页 ' + artList.filter(isHad).length + ' 篇已入库' : '')),
				h('button', {
					type: 'button', disabled: artBusy || artLoading,
					style: S.mini,
					onClick: () => {
						// 全选只选「还没入库的」。已入库的再取一遍就是白扣积分。
						const fresh = artList.filter((x) => !isHad(x))
						const all = freshAllPicked()
						setArtPicked(all ? []
							: artPicked.concat(fresh.filter((x) => !artPicked.some((y) => artKey(y) === artKey(x)))))
					}
				}, freshAllPicked() ? '取消本页全选'
					: (freshPage().length === 0 ? '本页都采过了' : '全选本页（跳过已入库）'))) : null,
			artList.length ? h('div', {
				style: { display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '300px', overflowY: 'auto' }
			}, artList.map(artRow)) : null,
			artPager,
			artPayBar,
			artBusy ? h('div', {
				style: {
					height: '4px', borderRadius: '2px',
					background: 'color-mix(in srgb, #0b6bcb 18%, transparent)', overflow: 'hidden'
				}
			}, h('div', {
				style: {
					height: '100%',
					width: (artProg.total ? Math.round(artProg.done * 100 / artProg.total) : 0) + '%',
					background: '#0b6bcb', transition: 'width .2s'
				}
			})) : null,
			artReport ? h('div', { style: { fontSize: '11.5px', lineHeight: 1.75 } },
				artReport.ok.length
					? h('div', { style: { color: '#1a7f37' } }, '入库 ' + artReport.ok.length + ' 篇：' + artReport.ok.join('、'))
					: null,
				artReport.skipped
					? h('div', { style: { color: 'var(--dsw-alias-label-secondary)', marginTop: '4px' } },
						'跳过 ' + artReport.skipped + ' 篇重复勾选（没重复扣积分）')
					: null,
				// 疑似贴图的已经入库了，只是蒸溜会跳过。说清楚，
				// 免得用户以为这几篇没采进来又去点一遍 —— 那是白花钱。
				(artReport.img && artReport.img.length)
					? h('div', { style: { color: '#b54708', marginTop: '4px' } },
						'其中 ' + artReport.img.length + ' 篇疑似贴图（已入库，蒸溜时会跳过）：' + artReport.img.join('、'))
					: null,
				artReport.bad.length
					? h('div', { style: { color: '#b54708', marginTop: '4px' } },
						'没采到 ' + artReport.bad.length + ' 篇：',
						artReport.bad.map((s2) => h('div', { key: s2 }, '· ' + s2)))
					: null) : null)

		const artUrlPane = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
			h('div', { style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.75 } },
				'手上只有一篇别人转来的文章链接时用这个：直接取这一篇的正文入库，'
				+ '不用为了它把整个号采一遍。一次链接 = 扣一次积分（约 10 秒）。'
				+ '只支持公众号文章（mp.weixin.qq.com）。'),
			h('div', { style: { display: 'flex', gap: '7px', alignItems: 'center', flexWrap: 'wrap' } },
				h('input', {
					type: 'text', value: artUrl, disabled: artBusy,
					placeholder: 'https://mp.weixin.qq.com/s/...',
					onChange: (e) => { setArtUrl(e.target.value); setArtUrlReport(null) },
					style: {
						flex: '1 1 320px', minWidth: 0,
						border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 22%, transparent)',
						borderRadius: '7px', padding: '7px 10px', font: 'inherit',
						fontSize: '12.5px', background: 'transparent', color: 'inherit'
					}
				}),
				h('button', {
					type: 'button', disabled: artBusy || !artUrlClean || artUrlNotWx,
					style: {
						padding: '7px 16px', borderRadius: '7px', fontSize: '12.5px', fontWeight: 650,
						border: 'none', cursor: (artBusy || !artUrlClean || artUrlNotWx) ? 'default' : 'pointer',
						background: (artBusy || !artUrlClean || artUrlNotWx) ? 'color-mix(in srgb, #0b6bcb 40%, transparent)' : '#0b6bcb',
						color: '#fff'
					},
					onClick: () => fetchByUrl(sel)
				}, artBusy ? '采集中…' : '采集这篇')),
			artUrlHad
				? h('div', { style: { fontSize: '11.5px', color: '#1a7f37' } },
					'这条链接已经在库里了。再采一次会再扣一次积分、正文按新的覆盖。')
				: null,
			artUrlNotWx && !artUrlHad
				? h('div', { style: { fontSize: '11.5px', color: '#b54708' } },
					'这不是公众号文章链接，只支持 mp.weixin.qq.com')
				: null,
			artUrlReport ? h('div', { style: { fontSize: '11.5px', lineHeight: 1.75 } },
				artUrlReport.ok ? h('div', { style: { color: '#1a7f37' } }, '已入库：' + artUrlReport.ok) : null,
				artUrlReport.bad ? h('div', { style: { color: '#b54708' } }, '没采到：' + artUrlReport.bad) : null) : null)

		// 弹窗本体。关着的时候返回 null，不占位、不影响详情页布局。
		// 为什么是弹窗而不是就地展开：就地展开时「采集文章」这个按钮本身就是入口，
		// 点一下直接开拉接口扣积分，手滑点第二次就是又一轮。弹窗把动作分层：
		// 点【采集文章】只开窗（最多拉一页列表），真要花钱必须在窗里再点【采集选中】。
		const artModal = !artOpen ? null : h('div', {
			onClick: (e) => { if (e.target === e.currentTarget) closeArticles() },
			style: {
				position: 'fixed', inset: 0, zIndex: 62, background: 'rgba(0,0,0,0.55)',
				display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '20px'
			}
		},
			h('div', {
				style: {
					background: 'var(--dsw-alias-bg-layer-1)', borderRadius: '12px',
					width: '100%', maxWidth: '780px', maxHeight: '88vh',
					display: 'flex', flexDirection: 'column',
					boxShadow: '0 24px 70px rgba(0,0,0,0.42)'
				}
			},
				h('div', {
					style: {
						display: 'flex', alignItems: 'center', gap: '10px',
						padding: '14px 17px 11px',
						borderBottom: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 14%, transparent)'
					}
				},
					h('div', { style: { fontSize: '14px', fontWeight: 700 } }, '采集文章'),
					h('div', { style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)' } },
						sel.account_id ? ('redfox 号：' + sel.account_id) : '这个号还没有 redfox ID'),
					h('button', {
						type: 'button', disabled: artBusy,
						style: Object.assign({}, S.mini, { marginLeft: 'auto' }),
						onClick: closeArticles
					}, artBusy ? '采集中…' : '关闭')),
				h('div', { style: { display: 'flex', gap: '4px', padding: '11px 17px 0' } },
					['account', 'url'].map((m) => h('button', {
						key: 'am' + m,
						type: 'button', disabled: artBusy,
						style: {
							border: '1px solid ' + (artMode === m
								? '#0b6bcb'
								: 'color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)'),
							background: artMode === m ? 'color-mix(in srgb, #0b6bcb 10%, transparent)' : 'transparent',
							color: 'inherit', font: 'inherit', cursor: artBusy ? 'default' : 'pointer',
							borderRadius: '8px', padding: '6px 13px', fontSize: '12.5px',
							fontWeight: artMode === m ? 680 : 400
						},
						onClick: () => { setArtMode(m); setArtErr(''); setArtUrlReport(null) }
					}, m === 'account' ? '按账号采集' : '按链接采集'))),
				h('div', {
					style: {
						padding: '12px 17px 15px', overflowY: 'auto', minHeight: 0,
						display: 'flex', flexDirection: 'column', gap: '10px'
					}
				}, artMode === 'account' ? artAccountPane : artUrlPane)))

			// 已采文章分页：纯本地数据，不花钱，但一个号采到上百篇时一口气全铺
			// 下来根本没法看。取 10 条一页，卡片本来就有四行信息，再多就滚成一条线。
			const MINE_PAGE = 10
			const minePages = Math.max(1, Math.ceil(mine.length / MINE_PAGE))
			// 换账号时页码可能越界（新号文章少），夹一下而不是再存一份 state ——
			// 多一个「当前账号的页码」状态就多一处要同步。
			const minePageAt = Math.min(minePage, minePages - 1)
			const mineSlice = mine.slice(minePageAt * MINE_PAGE, minePageAt * MINE_PAGE + MINE_PAGE)

			const articleBlock = h('div', { style: { marginTop: '17px' } },
			h('div', { style: { display: 'flex', alignItems: 'baseline', gap: '9px', flexWrap: 'wrap', marginBottom: '9px' } },
				h('div', { style: { fontSize: '12.5px', fontWeight: 650 } }, '文章 ' + mine.length),
				h('div', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' } },
					'按采集先后倒序')),
			mine.length === 0
				? h('div', { style: S.placeholder }, '这个号还没有文章。点上面的【采集文章】，从 redfox 列出这个号的文章勾几篇进来。')
				: h('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } }, mineSlice.map(articleCard)),
			mine.length > MINE_PAGE ? h('div', {
				style: { display: 'flex', gap: '7px', alignItems: 'center', marginTop: '10px', flexWrap: 'wrap' }
			},
				h('button', {
					type: 'button', disabled: minePageAt <= 0,
					style: S.mini, onClick: () => setMinePage(Math.max(0, minePageAt - 1))
				}, '← 上一页'),
				h('div', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' } },
					'第 ' + (minePageAt + 1) + ' 页 / 共 ' + minePages + ' 页'),
				h('button', {
					type: 'button', disabled: minePageAt >= minePages - 1,
					style: S.mini, onClick: () => setMinePage(Math.min(minePages - 1, minePageAt + 1))
				}, '下一页 →')) : null)

			const detailHead = h('div', { style: S.head },
			h('button', {
				type: 'button', onClick: () => { setSelId(null); setMinePage(0) },
				style: Object.assign({}, S.mini, { marginBottom: '10px' })
			}, '← 返回列表'),
			h('div', { style: { display: 'flex', alignItems: 'baseline', gap: '10px', flexWrap: 'wrap' } },
				h('h1', { style: S.h1 }, sel.name),
				h('span', { style: S.tag }, BENCH_PLATFORM[sel.platform] || sel.platform),
				sel.track ? h('span', { style: S.tag }, sel.track) : null),
			h('p', { style: S.sub }, detailSub))

			return h('div', { style: { display: 'flex', flexDirection: 'column', minHeight: 0, flex: '1 1 auto' } },
			detailHead,
			h('div', { style: S.body },
				props.error ? h('div', { style: S.err }, '数据层不可用：' + props.error) : null,
				detailCard,
			artModal,
				articleBlock))
		}

		// ── 列表页 ──
		const card = (a) => h('div', {
			key: 'a' + a.id,
			onClick: () => { setSelId(a.id); setMinePage(0) },
			style: {
			border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 18%, transparent)',
			borderRadius: '12px', padding: '16px 18px', cursor: 'pointer',
			display: 'flex', flexDirection: 'column',
			background: 'var(--dsw-alias-bg-layer-1)'
			}
		},
			h('div', { style: { display: 'flex', gap: '10px', alignItems: 'center' } },
			// 头像只在采集过时才有；手填的老账号没有头像，就用首字顶个方块。
			// 不画成灰色占位图 —— 那看着像加载失败。
			a.avatar
				? h('img', {
				src: a.avatar, alt: '',
				style: { width: '34px', height: '34px', borderRadius: '8px', objectFit: 'cover', flex: '0 0 34px' }
				})
				: h('div', {
				style: {
					width: '34px', height: '34px', borderRadius: '8px', flex: '0 0 34px',
					display: 'flex', alignItems: 'center', justifyContent: 'center',
					background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 10%, transparent)',
					fontSize: '14px', fontWeight: 700
				}
				}, String(a.name || '?').slice(0, 1)),
			h('div', { style: { minWidth: 0 } },
				h('div', { style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)' } }, a.track || '未分类'),
				h('div', { style: { fontSize: '17px', fontWeight: 680, marginTop: '2px', lineHeight: 1.3, wordBreak: 'break-all' } }, a.name))),
			// 认证信息单独一行、不塞进 pairGrid：它常常很长（「微信认证：某某工作室」），
			// 塞进两列网格会把同一行的「最近发文」挤成两三行。
			a.verify ? h('div', {
			style: { fontSize: '11.5px', marginTop: '8px', lineHeight: 1.6, wordBreak: 'break-all' }
			}, a.verify) : null,
			pairGrid(a, true),
			h('div', {
			style: {
				marginTop: 'auto', paddingTop: '13px',
				display: 'flex', alignItems: 'center', gap: '10px',
				borderTop: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 12%, transparent)'
			}
			},
			h('button', {
				type: 'button',
				onClick: (e) => { if (e && e.stopPropagation) e.stopPropagation(); setSelId(a.id) },
				style: Object.assign({}, S.mini, { border: 'none', background: 'transparent', padding: '0', fontWeight: 600 })
			}, '查看详情 →'),
			// 采集/更新资料。放在页脚右侧、和「查看详情」同一行：
			// 它补的是这个账号本身的资料，属于「这个号」的事，不该藏进详情页。
			// 没采过的显示「采集资料」，采过的显示「更新资料」—— 两种状态一眼能分。
			h('button', {
				type: 'button',
				title: a.collected_at
					? ('资料来自 redfox，上次采集 ' + String(a.collected_at).slice(0, 16))
					: '按账号名去 redfox 查这个号的资料',
				onClick: (e) => {
				if (e && e.stopPropagation) e.stopPropagation()
				startLookup(a)
				},
				style: Object.assign({}, S.mini, { marginLeft: 'auto', padding: '0', border: 'none', background: 'transparent', fontWeight: 600, color: '#0b6bcb' })
			}, a.collected_at ? '更新资料' : '采集资料')))

		const filterBar = h('div', {
			style: {
			border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 18%, transparent)',
			borderRadius: '12px', padding: '14px 16px',
			display: 'flex', gap: '12px', alignItems: 'flex-end', flexWrap: 'wrap'
			}
		},
			h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', flex: '0 0 170px' } },
			h('div', { style: F.label }, '赛道'),
			h('select', {
				value: qTrack,
				onChange: (e) => setQTrack(e.target.value),
				style: F.input
			},
				h('option', { value: '' }, '全部赛道'),
				TRACK_GROUPS.map((g) => h('optgroup', { key: g.label, label: g.label },
					g.items.map((t) => h('option', { key: t, value: t }, t)))))),
			h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', flex: '1 1 220px', minWidth: '180px' } },
			h('div', { style: F.label }, '账号名称'),
			h('input', {
				value: qName, placeholder: '输入名称后搜索',
				onChange: (e) => setQName(e.target.value),
				onKeyDown: (e) => { if (e.key === 'Enter') setApplied({ track: qTrack, name: qName }) },
				style: F.input
			})),
			h('button', {
			type: 'button',
			onClick: () => setApplied({ track: qTrack, name: qName }),
			style: Object.assign({}, S.mini, {
				padding: '8px 20px', fontWeight: 650,
				background: '#0b6bcb', color: '#fff', borderColor: '#0b6bcb'
			})
			}, '搜索'),
			h('button', {
			type: 'button',
			onClick: () => { setQTrack(''); setQName(''); setApplied({ track: '', name: '' }) },
			style: Object.assign({}, S.mini, { padding: '8px 16px' })
			}, '重置'))

		// 候选一行：头像 + 名字 + 微信号 + 分类/认证 + 简介。
		// 这些全是 redfox 给的原文，一个字段都不推断 —— 判断「是不是这个号」就靠它们。
		const candCard = (c) => {
			const on = picked === c.accountId
			const where = [c.province, c.city].filter(has).join(' ')
			return h('div', {
			key: 'c' + c.accountId,
			onClick: () => pickCandidate(c),
			style: {
				display: 'flex', gap: '11px', alignItems: 'flex-start',
				padding: '10px 11px', borderRadius: '9px', cursor: 'pointer',
				border: '1px solid ' + (on ? '#0b6bcb'
				: 'color-mix(in srgb, var(--dsw-alias-label-primary) 16%, transparent)'),
				background: on ? 'color-mix(in srgb, #0b6bcb 8%, transparent)' : 'transparent'
			}
			},
			c.avatar
				? h('img', {
				src: c.avatar, alt: '',
				style: { width: '38px', height: '38px', borderRadius: '8px', objectFit: 'cover', flex: '0 0 38px' }
				})
				: h('div', {
				style: {
					width: '38px', height: '38px', borderRadius: '8px', flex: '0 0 38px',
					display: 'flex', alignItems: 'center', justifyContent: 'center',
					background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 10%, transparent)',
					fontSize: '15px', fontWeight: 700
				}
				}, String(c.name || '?').slice(0, 1)),
			h('div', { style: { minWidth: 0, flex: '1 1 auto' } },
			h('div', { style: { display: 'flex', gap: '7px', alignItems: 'baseline', flexWrap: 'wrap' } },
				h('span', { style: { fontSize: '13px', fontWeight: 650, wordBreak: 'break-all' } }, c.name || '(无名)'),
				c.apiType ? h('span', { style: S.tag }, c.apiType) : null,
				c.index ? h('span', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' } },
				'指数 ' + Number(c.index).toFixed(1)) : null,
				on ? h('span', { style: Object.assign({}, S.tag, { color: '#1a7f37' }) }, '已选中') : null),
			h('div', { style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', marginTop: '3px', wordBreak: 'break-all' } },
				(c.accountId ? '微信号 ' + c.accountId : '微信号未知') + (where ? ' · ' + where : '')),
			c.verify ? h('div', { style: { fontSize: '11.5px', marginTop: '3px' } }, c.verify) : null,
			c.desc ? h('div', {
				style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', marginTop: '4px', lineHeight: 1.6 }
			}, c.desc) : null))
		}

		// 有候选但还没选 → 只显示候选；选了 / 一个候选都没有 → 显示确认区。
		// 没搜之前 cands 是空的，确认区直接露出来，想跳过搜索手动填也行。
		// 按链接认号也算「选了」：它只回一条结果，而且有些文章 redfox 就是不给
		// accountId（后端在 notes 里说明了）。那时 picked 是空，但人已经看到资料了，
		// 不让他存就是卡死 —— 反正名字都填好了，存下去就对。
		const showForm = !cands.length || !!picked || !!urlInfo

		const addForm = !adding ? null : h('div', {
			style: {
			border: '1px solid color-mix(in srgb, #0b6bcb 26%, transparent)',
			background: 'color-mix(in srgb, #0b6bcb 5%, transparent)',
			borderRadius: '10px', padding: '13px 15px', marginBottom: '12px',
			display: 'flex', flexDirection: 'column', gap: '9px'
			}
		},
			h('div', { style: { display: 'flex', alignItems: 'baseline', gap: '9px', flexWrap: 'wrap' } },
			h('div', { style: { fontSize: '12.5px', fontWeight: 650 } }, '采集一个对标账号'),
			h('span', { style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)' } },
				'两种都行：按账号名搜（重名的号很多，要自己挑），'
					+ '或者粘一篇它的文章链接 —— 链接是硬标识，认得更准')),
			// 按文章链接认号（2026-11-22 加）。
			// 为什么需要：上面那个搜索是模糊匹配，名字打不全就认错号；
			// 链接是硬标识，一条链接只可能属于一个号。
			h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
			h('input', {
				value: urlInput, placeholder: '或者粘一篇它的文章链接（mp.weixin.qq.com/…）',
				onChange: (e) => setUrlInput(e.target.value),
				onKeyDown: (e) => { if (e.key === 'Enter') byUrl() },
				style: Object.assign({}, F.input, { flex: '1 1 260px', width: 'auto' })
			}),
			h('button', {
				type: 'button', disabled: urlBusy, onClick: () => byUrl(),
				style: Object.assign({}, S.mini, {
					padding: '8px 16px', fontWeight: 650,
					background: '#0b6bcb', color: '#fff', borderColor: '#0b6bcb'
				})
			}, urlBusy ? '认号中…' : '按链接认号')),
			h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
			h('input', {
				value: lookName, placeholder: '账号名，例如：洞见',
				onChange: (e) => setLookName(e.target.value),
				onKeyDown: (e) => { if (e.key === 'Enter') lookUp() },
				style: Object.assign({}, F.input, { flex: '1 1 220px', width: 'auto' })
			}),
			h('button', {
				type: 'button', disabled: looking, onClick: () => lookUp(),
				style: Object.assign({}, S.mini, {
				padding: '8px 20px', fontWeight: 650,
				background: '#0b6bcb', color: '#fff', borderColor: '#0b6bcb'
				})
			}, looking ? '搜索中…' : '搜索')),
			lookErr ? h('div', { style: { fontSize: '11.5px', color: '#b54708', lineHeight: 1.7 } }, lookErr) : null,
			urlInfo ? h('div', { style: { fontSize: '11.5px', color: '#0b6bcb', lineHeight: 1.7 } },
				'按链接认出「' + urlInfo.name + '」。下面是 redfox 里的资料，'
					+ '头像、微信号、简介对得上就是它，核对一眼再定赛道保存。'
					+ (urlInfo.title ? '这篇《' + urlInfo.title + '》的正文也顺带拿到了，保存账号时一起入库。' : '')) : null,
			urlInfo && urlInfo.notes.length ? h('div', {
				style: { fontSize: '11.5px', color: '#b54708', lineHeight: 1.7 }
			}, urlInfo.notes.join(' ')) : null,
			cands.length ? h('div', {
			style: {
				display: 'flex', flexDirection: 'column', gap: '7px',
				maxHeight: '330px', overflowY: 'auto'
			}
			}, cands.map(candCard)) : null,
			// 认号只有一条结果，说「共 1 个候选」反而像让人挑，这行只给按名字搜。
			looked && cands.length && !urlInfo ? h('div', { style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)' } },
			'共 ' + cands.length + ' 个候选。点一个选中，再定赛道和归属。') : null,
			showForm ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: '9px' } },
			h('div', { style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)' } },
				picked || urlInfo ? '确认信息：名字和微信号来自 redfox，可以改；赛道要自己选。'
				: '也可以直接手动填（redfox 的库里没有这个号时用这条）。'),
			h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
				h('input', {
				value: form.name, placeholder: '账号名（必填）',
				onChange: (e) => setForm(Object.assign({}, form, { name: e.target.value })),
				style: Object.assign({}, F.input, { flex: '1 1 180px', width: 'auto' })
				}),
				h('input', {
				value: form.accountId, placeholder: '平台 ID / 微信号（可空）',
				onChange: (e) => setForm(Object.assign({}, form, { accountId: e.target.value })),
				style: Object.assign({}, F.input, { flex: '1 1 180px', width: 'auto' })
				})),
			h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' } },
				h('select', {
				value: form.platform,
				onChange: (e) => setForm(Object.assign({}, form, { platform: e.target.value })),
				style: Object.assign({}, F.input, { flex: '0 0 130px', width: 'auto' })
				}, Object.keys(BENCH_PLATFORM).map((k) => h('option', { key: k, value: k }, BENCH_PLATFORM[k]))),
				h('select', {
				value: form.track,
				onChange: (e) => setForm(Object.assign({}, form, { track: e.target.value })),
				style: Object.assign({}, F.input, { flex: '1 1 140px', width: 'auto' })
				},
				h('option', { value: '' }, '赛道（可空）'),
				TRACK_GROUPS.map((g) => h('optgroup', { key: g.label, label: g.label },
					g.items.map((t) => h('option', { key: t, value: t }, t))))),
				h('label', { style: { display: 'flex', gap: '6px', alignItems: 'center', fontSize: '11.5px', cursor: 'pointer' } },
				h('input', {
					type: 'checkbox', checked: !!form.isSelf,
					onChange: (e) => setForm(Object.assign({}, form, { isSelf: e.target.checked }))
				}), '这是我自己 / 有授权的号'),
				h('button', {
				style: Object.assign({}, S.mini, {
					marginLeft: 'auto', background: '#0b6bcb', color: '#fff',
					borderColor: '#0b6bcb', fontWeight: 650
				}),
				type: 'button', disabled: busy, onClick: save
				}, busy ? '保存中…' : '保存')))
			: null)

		const listHead = h('div', { style: S.head },
			h('div', { style: { display: 'flex', alignItems: 'flex-start', gap: '12px', flexWrap: 'wrap' } },
			h('div', { style: { minWidth: 0 } },
				h('h1', { style: S.h1 }, '对标账号'),
				h('p', { style: S.sub }, '共 ' + accounts.length + ' 个账号 · ' + articles.length + ' 篇文章。'
				+ '盯住同行怎么写；攒够 ' + DISTILL_MIN + ' 篇能蒸溜出一种写作风格。')),
			h('button', {
				type: 'button', onClick: () => setAdding(!adding),
				style: Object.assign({}, S.mini, {
				marginLeft: 'auto', padding: '8px 14px', fontWeight: 650,
				background: '#0b6bcb', color: '#fff', borderColor: '#0b6bcb'
				})
			}, adding ? '收起' : '＋ 采集账号')))

		const noteLine = h('div', {
			style: {
			fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)',
			lineHeight: 1.8, marginTop: '10px'
			}
		},
			h('div', null, '「已采文章」是本地真实采集入库的篇数，不是对方账号的总发文量；「未采集」表示还没采过。'),
			h('div', null, '头像、简介、认证、地区、redfox 指数是采集时 redfox 返回的原文，没有的就空着 —— '
				+ '不猜、不补。赛道是自己选的，不跟着 redfox 的分类走。'),
			h('div', null, '账号类型标「他人」的，二创时注意原创度 —— 换角度重写，别整段搬。'))

		const countLine = h('div', { style: { fontSize: '12.5px', fontWeight: 650, margin: '16px 0 10px' } },
			'共 ' + shown.length + ' 个账号')

		const listBody = shown.length === 0
			? h('div', { style: S.placeholder }, accounts.length === 0
			? '还没有账号。点右上角「＋ 采集账号」按名字搜一个。'
			: '没有符合筛选条件的账号。点【重置】看全部。')
			: h('div', {
			style: {
				display: 'grid', gap: '12px',
				gridTemplateColumns: 'repeat(auto-fill, minmax(290px, 1fr))'
			}
			}, shown.map(card))

		return h('div', { style: { display: 'flex', flexDirection: 'column', minHeight: 0, flex: '1 1 auto' } },
			listHead,
			h('div', { style: S.body },
			props.error ? h('div', { style: S.err }, '数据层不可用：' + props.error) : null,
			addForm,
			filterBar,
			noteLine,
			countLine,
			listBody))
		}

		// ── 发布管理：列表 + 详情抽屉 ──
		// 字段参照创作库：标题 / 来源选题 / 赛道 / 账号 / 方式 / 状态 / 时间。
		// 关键区分：方式 draft = 只进草稿箱（读者看不到）；published = 已群发。
		const PUB_METHOD = { draft: '进草稿箱', published: '群发' }
		const PUB_STATUS = {
			pending: '待上传', uploaded: '已上传草稿箱',
			published: '已群发', failed: '失败'
		}

		// ── 卡片图标（2026-12-10 加）──────────────────────────────
		//
		// 为什么改成图标：卡片底部挤了 7 个操作，全写成文字宽得放不下，
		// 一换行卡片高度就乱。图标固定 32×32，7 个一排刚好，卡片高度也稳定。
		//
		// 每个图标都配了 title 属性（悬停显示），不然光看形状要猜。
		// 用内联 SVG 而不是字体图标：不用额外加载资源，颜色跟着 currentColor 走，
		// 亮暗主题都不会错。
		const CARD_ICONS = {
			// 配图：相框 + 山
			illustrate: 'M3 3h18v18H3z M8.5 8.5a1.5 1.5 0 1 0 0 .01 M21 15l-5-5L5 21',
			// 排版：T 字
			typeset: 'M4 7V4h16v3 M9 20h6 M12 4v16',
			// 详情：圆圈 i
			detail: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18 M12 16v-4 M12 8h.01',
			// 制作封面：星
			cover: 'M12 3l2.4 5.3 5.6.7-4.1 3.9 1 5.6-4.9-2.7-4.9 2.7 1-5.6L4 9l5.6-.7z',
			// 插入图位：图片框
			insertImg: 'M3 5h18v14H3z M3 13l4-4 4 4 3-3 7 7',
			// 发布：向上箭头
			publish: 'M12 19V5 M5 12l7-7 7 7',
			// 移除：垃圾桶
			remove: 'M4 7h16 M10 11v6 M14 11v6 M6 7l1 13h10l1-13 M9 7V4h6v3',
			// 全文：文档
			fulltext: 'M6 3h9l3 3v15H6z M15 3v3h3 M9 12h6 M9 16h6'
		}

		/** 渲染一个卡片图标按钮。 */
		function cardIconBtn(key, title, onClick, opts) {
			const o = opts || {}
			return h('button', {
				key: o.key || key,
				type: 'button',
				title: title,
				'aria-label': title,
				disabled: !!o.disabled,
				style: {
					width: '32px', height: '32px',
					display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
					border: 0, borderRadius: '8px', background: o.primary ? '#111' : 'transparent',
					cursor: o.disabled ? 'default' : 'pointer',
					color: o.primary ? '#fff' : (o.danger ? '#8a867c' : '#6e6a60'),
					opacity: o.disabled ? .35 : 1,
					font: 'inherit', padding: 0, flex: '0 0 auto',
					transition: 'background .15s, color .15s'
				},
				onMouseEnter: (e) => {
					if (o.disabled) return
					e.currentTarget.style.background = o.primary ? '#000' : (o.danger ? '#fdeaea' : '#f0eee9')
					if (o.danger) e.currentTarget.style.color = '#c0392b'
					else if (!o.primary) e.currentTarget.style.color = '#111'
				},
				onMouseLeave: (e) => {
					if (o.disabled) return
					e.currentTarget.style.background = o.primary ? '#111' : 'transparent'
					e.currentTarget.style.color = o.primary ? '#fff' : (o.danger ? '#8a867c' : '#6e6a60')
				},
				onClick
			},
				h('svg', {
					viewBox: '0 0 24 24', width: 18, height: 18,
					fill: 'none', stroke: 'currentColor', strokeWidth: 1.7,
					strokeLinecap: 'round', strokeLinejoin: 'round'
				},
					(CARD_ICONS[key] || '').split(' M').filter(Boolean).map((d, idx) =>
						h('path', { key: 'p' + idx, d: idx === 0 ? d : 'M' + d }))
				)
			)
		}

		// ── 排版面板（2026-12-09 加）──────────────────────────────
		//
		// 左边选模版 / 配色 / 微调，右边 414px 手机预览（和公众号真机同宽）。
		//
		// 为什么不直接复用「全文」弹窗：那个是看草稿原文的，
		// 这里是看**排版后**的样子，而且参数一变就要重渲 —— 两张不同的界面。
		//
		// 数据流向：
		//   GET  /api/workbench/typeset?themes=1  → 模版清单（一次性）
		//   POST /api/workbench/typeset           → 带参数渲染，返回 HTML
		// 渲染结果只在内存里，**不落盘**（不覆盖 article.html）。
		const TYPESET_FONT_SIZES = ['14px', '15px', '16px', '17px']
		const TYPESET_LINE_HEIGHTS = [
			{ v: '1.6', label: '紧凑' },
			{ v: '1.8', label: '舒适' },
			{ v: '2.0', label: '宽松' }
		]
		const TYPESET_RADII = [
			{ v: '0', label: '直角' },
			{ v: '8', label: '微圆角' },
			{ v: '16', label: '大圆角' }
		]
		const TYPESET_H2 = [
			{ v: 'bar', label: '左竖条' },
			{ v: 'pill', label: '胶囊' },
			{ v: 'center', label: '居中底线' },
			{ v: 'underline', label: '细底线' }
		]

		/**
		 * 从完整 HTML 文档里抽出 <body> 里的正文片段。
		 *
		 * 为什么要抽：公众号后台编辑器只接受**正文片段**粘贴。
		 * 把整份 <!doctype html><html><head>... 一起粘进去，
		 * 后台会把它当成非法内容丢掉一大截，或者干脆粘出空白。
		 *
		 * format.py 的产物本来就是一个 <section> 片段，
		 * 是我们为了 iframe 预览才包成完整文档的 —— 这里再剥回去。
		 */
		function previewBody(html) {
			const s = String(html || '')
			const m = s.match(/<body[^>]*>([\s\S]*?)<\/body>/i)
			return m ? m[1].trim() : s
		}

		/**
		 * 手机状态栏上的时间（HH:MM）。
		 * 只是装饰，但有了它「像手机」的感觉立刻不一样。
		 * 组件渲染时取一次就够，不需要每秒走。
		 */
		function timeNow() {
			try {
				const d = new Date()
				return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
			} catch (e) { return '--:--' }
		}

		/**
		 * 把一段 HTML 在新的标签页里打开（排版预览用）。
		 *
		 * 为什么要它：iframe 预览只能「看」，没法放大、没法翻到手机上试、
		 * 也没法用浏览器自带的「查看源代码」。开个真标签页这些全有。
		 *
		 * 用 Blob URL 而不是 data: URL —— 整篇带图的 HTML 动辄几 MB，
		 * 浏览器对 data: 地址有长度限制，超了就是空白页。
		 */
		function openInNewTab(html) {
			try {
				const blob = new Blob([html], { type: 'text/html' })
				const url = URL.createObjectURL(blob)
				window.open(url, '_blank', 'noopener,noreferrer')
				// 一分钟后再释放：立刻 revoke 会让新标签页加载不到
				setTimeout(() => { try { URL.revokeObjectURL(url) } catch (e) { /* 忽略 */ } }, 60000)
			} catch (e) {
				/* 打不开就算了，不阻断预览 */
			}
		}

		function TypesetPanel(props) {
			const draft = props.draft || {}
			const [themes, setThemes] = React.useState([])
			const [loadErr, setLoadErr] = React.useState('')
			const [loading, setLoading] = React.useState(true)

			// 当前选择
			const [theme, setTheme] = React.useState('')
			const [scheme, setScheme] = React.useState('')
			const [color, setColor] = React.useState('')
			const [fontSize, setFontSize] = React.useState('')
			const [lineHeight, setLineHeight] = React.useState('')
			const [radius, setRadius] = React.useState('')
			const [h2Style, setH2Style] = React.useState('')

			const [html, setHtml] = React.useState('')
			const [rendering, setRendering] = React.useState(false)
			const [renderErr, setRenderErr] = React.useState('')
			const [log, setLog] = React.useState([])
			// 源 Markdown 正文（「复制正文」用）与图片内联统计
			const [srcText, setSrcText] = React.useState('')
			const [images, setImages] = React.useState({ total: 0, inlined: 0, skipped: [] })
			// 预览展示方式：phone 手机 / desktop 宽屏（2026-12-10 加）
			// 默认手机：公众号读者九成在手机上读，先看手机端才符合实际。
			const [view, setView] = React.useState('phone')

			// 拉模版清单
			React.useEffect(() => {
				let alive = true
				;(async () => {
					try {
						const r = await apiGet('/api/workbench/typeset?themes=1')
						if (!alive) return
						if (!r || r.ok === false) {
							setLoadErr((r && r.error) || '排版技能不可用')
							setLoading(false)
							return
						}
						const list = r.themes || []
						setThemes(list)
						// 默认选第一个模版 + 它的默认配色
						if (list.length) {
							setTheme(list[0].name)
							const def = (list[0].schemes || []).find((s) => s.def)
								|| (list[0].schemes || [])[0]
							if (def) { setScheme(def.name); setColor(def.color) }
						}
						setLoading(false)
					} catch (e) {
						if (!alive) return
						setLoadErr(String((e && e.message) || e))
						setLoading(false)
					}
				})()
				return () => { alive = false }
			}, [])

			// 渲染：参数一变就重渲（AI 面板之外最要紧的就是「即改即看」）
			const renderSeq = React.useRef(0)
			const render = React.useCallback(async () => {
				if (!draft.id || !theme) return
				const seq = ++renderSeq.current
				setRendering(true)
				setRenderErr('')
				try {
					const r = await apiPost('/api/workbench/typeset', {
						id: draft.id, theme, scheme, color,
						fontSize, lineHeight, radius, h2Style
					})
					if (seq !== renderSeq.current) return   // 过期结果丢弃
					if (!r || r.ok === false) {
						setRenderErr((r && r.error) || '排版失败')
						setLog((r && r.log) || [])
					} else {
						setHtml(r.html || '')
						setLog(r.log || [])
						setImages(r.images || { total: 0, inlined: 0, skipped: [] })
						setSrcText(r.sourceText || '')
					}
				} catch (e) {
					if (seq === renderSeq.current) setRenderErr(String((e && e.message) || e))
				} finally {
					if (seq === renderSeq.current) setRendering(false)
				}
			}, [draft.id, theme, scheme, color, fontSize, lineHeight, radius, h2Style])

			React.useEffect(() => { render() }, [render])

			const curTheme = themes.find((t) => t.name === theme) || null

			const T = {
				mask: {
					position: 'fixed', inset: 0, zIndex: 90,
					background: 'color-mix(in srgb, #000 42%, transparent)'
				},
				box: {
					position: 'fixed', inset: '24px 40px', zIndex: 91,
					display: 'flex', flexDirection: 'column', overflow: 'hidden',
					background: 'var(--dsw-alias-bg-layer-1)',
					border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 18%, transparent)',
					borderRadius: '14px',
					boxShadow: '0 24px 60px -20px rgba(0,0,0,.4)'
				},
				head: {
					display: 'flex', alignItems: 'center', gap: '10px',
					padding: '12px 16px', borderBottom: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 12%, transparent)'
				},
				h1: { margin: 0, fontSize: '15px', fontWeight: 700 },
				sub: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
				body: { display: 'flex', flex: '1 1 auto', minHeight: 0 },
				left: {
					width: '336px', flex: '0 0 336px', overflowY: 'auto',
					padding: '14px', display: 'flex', flexDirection: 'column', gap: '14px',
					borderRight: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 12%, transparent)'
				},
				// 右栏改成 flex 纵向撑满（2026-12-09 修）
				//
				// 原来 right 是 overflow:auto + padding，iframe 写死 height:70vh。
				// 两个毛病：窗口一变大底部空一大块；窗口变小又滚得乱七八糟。
				// 现在：工具栏固定高度 + 预览区 flex:1 撑满剩余空间。
				right: {
					flex: '1 1 auto', minWidth: 0,
					display: 'flex', flexDirection: 'column',
					background: '#f2f2f0', overflow: 'hidden'
				},
				toolbar: {
					display: 'flex', alignItems: 'center', gap: '8px',
					padding: '10px 14px', flex: '0 0 auto',
					borderBottom: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 12%, transparent)',
					background: 'var(--dsw-alias-bg-layer-1)'
				},
				// 预览滚动容器：撑满，超出才滚动
				// 预览容器（2026-12-10 修）
				//
				// 原来 alignItems 是 flex-start：子元素按自身内容高度收缩，
				// 于是宽屏框只到 minHeight 就停住，下面留一大片空白，
				// 窗口越高空得越多。改成 stretch，让子元素撑满可用高度。
				//
				// minHeight: 0 是关键 —— flex 子项默认 min-height:auto，
				// 不写它内部滚动区域会把容器顶大，反而溢出。
				previewWrap: {
					flex: '1 1 auto', minHeight: 0, overflow: 'hidden',
					padding: '18px', display: 'flex', justifyContent: 'center',
					alignItems: 'stretch'
				},

				// ── 展示方式切换 ──
				segWrap: {
					display: 'inline-flex', padding: '2px', borderRadius: '8px',
					background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent)',
					gap: '2px'
				},
				segBtn: {
					padding: '4px 12px', fontSize: '12px', border: 0, cursor: 'pointer',
					borderRadius: '6px', background: 'transparent', font: 'inherit',
					color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap'
				},
				segOn: {
					background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)',
					fontWeight: 600, boxShadow: '0 1px 3px rgba(0,0,0,.12)'
				},

				// ── 手机机身 ──
				//
				// 设计取舍：**不做等比缩放**。414pt 是公众号真机宽度，
				// 在这里 1:1 呈现，字号、行距、折行位置都和手机上一模一样。
				// 缩放着看虽然「装得下」，但字会变小，看着跟真机不是一个东西。
				phoneBody: {
					position: 'relative',
					// 高度由外层 stretch 给：previewWrap 是 flex 行 + alignItems:stretch，
					// 子项不写 height 就自动拉满交叉轴。写 height:100% 反而失效
					// （百分比要有确定的父高度才算得出来），上一版就是这么塌成一条的。
					width: '414px', flex: '0 0 414px',
					alignSelf: 'stretch', minHeight: 0,
					margin: '0 auto',
					borderRadius: '42px',
					padding: '12px',
					background: 'linear-gradient(160deg, #2b2b2e 0%, #16161a 100%)',
					boxShadow: '0 18px 50px -12px rgba(0,0,0,.45), inset 0 0 0 1px rgba(255,255,255,.08)'
				},
				// 侧边实体按键
				btnVolUp: {
					position: 'absolute', left: '-2px', top: '128px', width: '3px', height: '30px',
					borderRadius: '2px', background: '#3a3a3e'
				},
				btnVolDown: {
					position: 'absolute', left: '-2px', top: '172px', width: '3px', height: '30px',
					borderRadius: '2px', background: '#3a3a3e'
				},
				btnPower: {
					position: 'absolute', right: '-2px', top: '146px', width: '3px', height: '46px',
					borderRadius: '2px', background: '#3a3a3e'
				},
				// 屏幕本体
				phoneScreen: {
					display: 'flex', flexDirection: 'column',
					width: '100%', height: '100%',
					borderRadius: '32px', overflow: 'hidden', background: '#fff'
				},
				statusBar: {
					flex: '0 0 auto', display: 'flex', alignItems: 'center',
					justifyContent: 'space-between',
					padding: '6px 22px 4px', background: '#fff', color: '#111'
				},
				wxBar: {
					flex: '0 0 auto', display: 'flex', alignItems: 'center', gap: '8px',
					padding: '6px 12px 10px', background: '#fff',
					borderBottom: '1px solid #ededed'
				},
				homeBar: {
					flex: '0 0 auto', height: '18px', background: '#fff',
					display: 'flex', alignItems: 'center', justifyContent: 'center'
				},

				// ── 宽屏外壳 ──
				// 宽屏外壳：撑满预览区高度（2026-12-10 修）
				// 原来 minHeight 620px，窗口一高就露底。
				deskShell: {
					// 同 phoneBody：靠外层 stretch 拿高度，不写 height/maxHeight
					width: '100%', maxWidth: '760px',
					alignSelf: 'stretch', minHeight: 0,
					display: 'flex', flexDirection: 'column',
					background: '#fff', borderRadius: '10px', overflow: 'hidden',
					boxShadow: '0 2px 14px -4px rgba(0,0,0,.18)'
				},
				deskBar: {
					flex: '0 0 auto', padding: '8px 14px', background: '#f7f7f7',
					borderBottom: '1px solid #e8e8e8'
				},
				// iframe 高度（2026-12-10 修）
				//
				// 原来写 `height:100% + minHeight:640px`。毛病是：
				// 父级若没有确定高度，100% 不生效，就退到 minHeight，
				// 于是框只有 640 高、下面一片空白。
				//
				// 现在父级是 flex 容器且给了确定高度，iframe 用 flex:1 填满，
				// 不设 minHeight —— 高度完全由外层容器决定。
				// iframe 高度（2026-12-10 二次修）
				//
				// iframe 是**替换元素**，在 flex 容器里 height:auto 不等于「填满」，
				// 它有自己的内在尺寸（默认 150px 上下）。只给 flex:1 不够。
				// 正确做法：flex:1 撑开 + height:100%（父级已有确定高度时生效）。
				// 父级（.pbody / .deskbody）是 flex:1 + min-height:0，高度是确定的。
				phoneFrame: {
					width: '100%', height: '100%', flex: '1 1 auto',
					border: 0, display: 'block', background: '#fff'
				},
				deskFrame: {
					width: '100%', height: '100%', flex: '1 1 auto',
					border: 0, display: 'block', background: '#fff'
				},
				// 手机框：宽度固定 414（公众号真机宽度），高度跟随内容，
				// 由 iframe 自己撑开（见 frame 的 height）
				phone: {
					width: '414px', flex: '0 0 414px',
					background: '#fff', borderRadius: '10px',
					overflow: 'hidden', height: 'fit-content',
					boxShadow: '0 2px 14px -4px rgba(0,0,0,.18)'
				},
				sec: { fontSize: '11.5px', fontWeight: 700, letterSpacing: '.4px', color: 'var(--dsw-alias-label-secondary)', marginBottom: '7px' },
				card: {
					display: 'block', width: '100%', textAlign: 'left', cursor: 'pointer',
					padding: '9px 11px', marginBottom: '6px',
					border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 16%, transparent)',
					borderRadius: '9px', background: 'transparent', font: 'inherit'
				},
				cardOn: {
					borderColor: '#0b6bcb',
					boxShadow: '0 0 0 1px #0b6bcb inset',
					background: 'color-mix(in srgb, #0b6bcb 7%, transparent)'
				},
				cardName: { fontSize: '13px', fontWeight: 650, marginBottom: '2px' },
				cardDesc: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.45 },
				chips: { display: 'flex', flexWrap: 'wrap', gap: '6px' },
				chip: {
					padding: '4px 10px', fontSize: '12px', cursor: 'pointer',
					border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 18%, transparent)',
					borderRadius: '999px', background: 'transparent', font: 'inherit'
				},
				chipOn: { background: '#0b6bcb', borderColor: '#0b6bcb', color: '#fff', fontWeight: 600 },
				swatch: {
					width: '22px', height: '22px', borderRadius: '50%', cursor: 'pointer',
					border: '2px solid transparent', flex: '0 0 auto'
				},
				swatchOn: { borderColor: '#0b6bcb', boxShadow: '0 0 0 2px #fff inset' },
				// iframe 高度按内容撑开（2026-12-09 修）
				//
				// 原来写死 70vh：窗口一大就留白，窗口一小又要把 iframe 自己滚一遍，
				// 外面还套一层滚动，两层滚动条打架。
				// 现在让它跟着正文长，外层 previewWrap 负责滚一次。
				// minHeight 给个下限，避免内容少时框太扁。
				frame: { width: '100%', height: '100%', minHeight: '520px', border: 0, display: 'block' },
				err: {
					padding: '10px 12px', borderRadius: '8px', fontSize: '12px',
					background: 'color-mix(in srgb, #c0392b 9%, transparent)', color: '#c0392b'
				}
			}

			const chipRow = (items, value, onPick) => h('div', { style: T.chips },
				items.map((it) => {
					const v = typeof it === 'string' ? it : it.v
					const label = typeof it === 'string' ? it : it.label
					return h('button', {
						key: 'c' + v, type: 'button',
						style: Object.assign({}, T.chip, value === v ? T.chipOn : null),
						onClick: () => onPick(value === v ? '' : v)
					}, label)
				}))

			return h('div', null,
				h('div', { style: T.mask, onClick: () => props.onClose() }),
				h('div', { style: T.box },
					h('div', { style: T.head },
						h('h1', { style: T.h1 }, '排版'),
						h('span', { style: T.sub },
							(draft.title || ('#' + draft.id)) + (rendering ? '　·　渲染中…' : '')),
						h('div', { style: { flex: '1 1 auto' } }),
						h('button', {
							type: 'button', style: Object.assign({}, S.mini, { marginLeft: 'auto' }),
							onClick: () => props.onClose(), title: '关闭（Esc）'
						}, '关闭')),

					h('div', { style: T.body },
						// ── 左栏：参数 ──
						h('div', { style: T.left },
							loadErr ? h('div', { style: T.err }, loadErr) : null,
							loading ? h('div', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' } }, '读取模版清单…') : null,

							// 模版
							themes.length ? h('div', null,
								h('div', { style: T.sec }, '模版'),
								themes.map((t) => h('button', {
									key: 'th' + t.name, type: 'button',
									style: Object.assign({}, T.card, theme === t.name ? T.cardOn : null),
									onClick: () => {
										setTheme(t.name)
										const def = (t.schemes || []).find((s) => s.def) || (t.schemes || [])[0]
										if (def) { setScheme(def.name); setColor(def.color) }
									}
								},
									h('div', { style: T.cardName }, t.name),
									t.desc ? h('div', { style: T.cardDesc }, t.desc) : null,
									t.fit ? h('div', { style: Object.assign({}, T.cardDesc, { marginTop: '5px' }) }, '适合：' + t.fit) : null
								))) : null,

							// 强调主色
							curTheme && (curTheme.schemes || []).length ? h('div', null,
								h('div', { style: T.sec }, '强调主色'),
								h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' } },
									(curTheme.schemes || []).map((s) => h('button', {
										key: 'sc' + s.name, type: 'button',
										title: s.name + ' ' + s.color + (s.desc ? '　' + s.desc : ''),
										style: Object.assign({}, T.swatch, { background: s.color },
											(color || '').toLowerCase() === s.color.toLowerCase() ? T.swatchOn : null),
										onClick: () => { setScheme(s.name); setColor(s.color) }
									})),
									// 自定义色
									h('input', {
										type: 'color', value: color || '#1F6F5F',
										title: '自定义主色',
										style: { width: '26px', height: '26px', padding: 0, border: '1px solid #ccc', borderRadius: '50%', background: 'none', cursor: 'pointer' },
										onChange: (e) => { setScheme(''); setColor(e.target.value.toUpperCase()) }
									})
								),
								color ? h('div', { style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', marginTop: '6px' } },
									(scheme || '自定义') + '　' + color) : null
							) : null,

							// 正文字号
							h('div', null,
								h('div', { style: T.sec }, '正文字号'),
								chipRow(TYPESET_FONT_SIZES, fontSize, setFontSize)),

							// 行间距
							h('div', null,
								h('div', { style: T.sec }, '行间距'),
								chipRow(TYPESET_LINE_HEIGHTS, lineHeight, setLineHeight)),

							// 圆角
							h('div', null,
								h('div', { style: T.sec }, '圆角'),
								chipRow(TYPESET_RADII, radius, setRadius)),

							// 二级标题
							h('div', null,
								h('div', { style: T.sec }, '二级标题样式'),
								chipRow(TYPESET_H2, h2Style, setH2Style)),

							h('div', { style: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.5 } },
								'不选就走模版原样。预览不会写盘，定稿仍走「定稿」流程。'),

							renderErr ? h('div', { style: T.err }, renderErr) : null,

							// 日志默认折叠（2026-12-09 修）
							//
							// 原来直接把 log.join('\n') 摊在左栏底部，结果用户看到
							// 一大片 [INFO] 和 markdown 原文，以为「底部多了一段代码」。
							// 日志只有出问题时才有人看，平时收起来，点「日志」才展开。
							log.length ? h('details', { style: { fontSize: '11.5px' } },
								h('summary', {
									style: { cursor: 'pointer', color: 'var(--dsw-alias-label-secondary)' }
								}, '渲染日志（' + log.length + ' 行）'),
								h('div', {
									style: {
										marginTop: '6px', padding: '8px', borderRadius: '6px',
										background: 'var(--dsw-alias-bg-layer-2, rgba(0,0,0,.04))',
										fontSize: '10.5px', lineHeight: 1.5,
										color: 'var(--dsw-alias-label-secondary)',
										whiteSpace: 'pre-wrap', wordBreak: 'break-all',
										fontFamily: 'monospace', maxHeight: '180px', overflowY: 'auto'
									}
								}, log.join('\n'))) : null
						),

						// ── 右栏：工具栏 + 手机预览 ──
						//
						// 原来只有一个光秃秃的 iframe（height:70vh），两个问题：
						//   ① 高度写死 70vh，窗口一大一小都对不上，底部留一大片空
						//   ② 除了看，什么都做不了 —— 排版完没法把结果带走
						// 现在：顶部工具栏（复制 HTML / 复制正文 / 新窗口打开 / 改字号）+ 撑满的预览
						h('div', { style: T.right },
							h('div', { style: T.toolbar },
								// 展示方式切换（2026-12-10 加）
								//
								// 为什么要有两种：公众号正文在手机和桌面两种宽度下
								// 的观感完全不同 —— 段落换行、图片呼吸感、标题折行都不一样。
								// 只在 414px 里看，改完到电脑上看会「怎么变松了」。
								h('div', { style: T.segWrap },
									h('button', {
										type: 'button',
										style: Object.assign({}, T.segBtn, view === 'phone' ? T.segOn : null),
										onClick: () => setView('phone')
									}, '📱 手机'),
									h('button', {
										type: 'button',
										style: Object.assign({}, T.segBtn, view === 'desktop' ? T.segOn : null),
										onClick: () => setView('desktop')
									}, '🖥 宽屏')
								),
								h('span', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', marginLeft: '4px' } },
									theme || '—'),
								h('span', { style: { fontSize: '12px', color: 'var(--dsw-alias-label-tertiary, #999)', marginLeft: '8px' } },
									view === 'phone' ? '414px' : '740px'),
								// 新窗口打开（2026-12-10 从右侧挪到这儿）
								//
								// 它不算「交付动作」，是「换个地方看」——
								// 和复制/发布混在一排，会让人以为它也是导出的一种。
								// 挨着宽度指示放，语义上更贴：都是「怎么看」。
								h('button', {
									type: 'button',
									style: {
										marginLeft: '6px', padding: '2px 8px', fontSize: '12px',
										border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 18%, transparent)',
										borderRadius: '6px', background: 'transparent', cursor: html ? 'pointer' : 'default',
										color: 'var(--dsw-alias-label-secondary)', font: 'inherit', opacity: html ? 1 : .45
									},
									disabled: !html,
									title: '在新标签页打开，可放大、可查看源代码',
									onClick: () => openInNewTab(html)
								}, '↗ 新窗口'),
								h('div', { style: { flex: '1 1 auto' } }),
								// 三个动作按「交付路径」排，从左到右是：
								//   复制到公众号 → 直接粘进公众号后台（最常用）
								// 复制源码       → 给需要手改 HTML 的人
								//   发布到公众号 → 走完整发布链路（配图、校验、进草稿箱）
								//
								// 2026-12-10 改：原来叫「复制HTML / 复制正文 / 新窗口打开」，
								// 三个名字都没说到点上 —— 用户要的是「粘到公众号里」，
								// 不是「复制一份 HTML 源码」。源码收进「复制源码」，
								// 新窗口打开那个功能并进标题栏（预览区右上角的 ↗）。
								h('button', {
									type: 'button',
									style: Object.assign({}, S.mini, {
										background: '#111', color: '#fff', borderColor: '#111', fontWeight: 600
									}),
									disabled: !html,
									title: '复制为富文本，直接粘进公众号后台编辑器',
									onClick: () => copyRich(
										previewBody(html), srcText || '（正文）',
										() => props.onToast && props.onToast('已复制，去公众号后台粘贴即可'),
										(msg) => props.onToast && props.onToast('复制失败：' + msg)
									)
								}, '复制到公众号'),
								h('button', {
									type: 'button', style: Object.assign({}, S.mini, { marginLeft: '6px' }),
									disabled: !html,
									title: '复制完整 HTML 源码（含 <!doctype> 与内联样式）',
									onClick: () => {
										copyText(html, () => props.onToast && props.onToast('已复制 HTML 源码'))
									}
								}, '复制源码'),
								h('button', {
									type: 'button',
									style: Object.assign({}, S.mini, { marginLeft: '6px' }),
									disabled: !html || !props.onPublish,
									title: '走完整发布流程：配图 → 校验 → 进公众号草稿箱',
									onClick: () => {
										// 发布要选号，交给外层那套弹窗（它会校验配图与符号）
										if (props.onPublish) props.onPublish(draft)
									}
								}, '发布到公众号')
							),
							h('div', { style: T.previewWrap },
								!html
									? h('div', { style: { padding: '40px 20px', textAlign: 'center', fontSize: '13px', color: '#888' } },
										rendering ? '渲染中…' : (renderErr ? '渲染失败，看左栏提示' : '选择模版后显示预览'))
									: view === 'phone'
										// ── 手机模式：画一个机身 ──
										//
										// 为什么要画机身而不是直接把 iframe 缩到 414：
										// 光一个白框看不出「这是手机」，也感觉不到边距。
										// 套上机身、状态栏、微信标题栏，才是用户真正会看到的样子。
										// 公众号真机宽度 414pt，这里 1:1 呈现，不加缩放。
										? h('div', { style: T.phoneBody },
											// 侧边按钮（纯装饰，让轮廓更像手机）
											h('div', { style: T.btnVolUp }),
											h('div', { style: T.btnVolDown }),
											h('div', { style: T.btnPower }),
											// 屏幕
											h('div', { style: T.phoneScreen },
												// 状态栏
												h('div', { style: T.statusBar },
													h('span', { style: { fontSize: '12px', fontWeight: 600 } }, timeNow()),
													h('div', { style: { display: 'flex', gap: '4px', alignItems: 'center' } },
														h('span', { style: { fontSize: '11px' } }, '●●●●'),
														h('span', { style: { fontSize: '10px' } }, 'WiFi'),
														h('span', { style: { fontSize: '11px' } }, '100%'))),
												// 微信标题栏
												h('div', { style: T.wxBar },
													h('span', { style: { fontSize: '15px', color: '#555' } }, '‹'),
													h('span', {
														style: { flex: '1 1 auto', textAlign: 'center', fontSize: '13px', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }
													}, draft.title || '预览'),
													h('span', { style: { fontSize: '15px', color: '#555' } }, '···')),
												// 正文
												// minHeight:0 必须有：flex 子项默认 min-height:auto，
												// 不写它内部内容会把容器顶大，iframe 反而被挤没
												h('div', { style: { flex: '1 1 auto', minHeight: 0, overflow: 'auto', background: '#fff' } },
													h('iframe', {
														title: '手机预览', style: T.phoneFrame,
														srcDoc: html, sandbox: 'allow-same-origin'
													})),
												// 底部 Home 条
												h('div', { style: T.homeBar })))
										// ── 宽屏模式：公众号网页版的正文宽度 ──
										//
										// 740px：公众号在桌面浏览器里的正文容器宽度。
										// 比 414 宽得多，正好能看出「一段在手机上折三行、桌面上只折两行」的差别。
										: h('div', { style: T.deskShell },
											h('div', { style: T.deskBar },
												h('span', { style: { fontSize: '12px', color: '#666' } }, '公众号 · 网页版 740px')),
											h('div', { style: { flex: '1 1 auto', minHeight: 0, overflow: 'auto' } },
												h('iframe', {
													title: '宽屏预览',
													style: T.deskFrame,
													srcDoc: html, sandbox: 'allow-same-origin'
												})))
							)
						)
					)
				)
			)
		}

		function PublishLibrary(props) {
			const pubs = props.publishes || []
			const sel = props.sel
			// ── 分页（2026-11-27 加）──
			// 发布记录会随着发稿一直累积。现在条数少，但没理由等到它慢才加。
			const [page, setPage] = React.useState(0)
			const PAGE_SIZE = 30
			const pageRows = pubs.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE)
			const pageCount = Math.max(1, Math.ceil(pubs.length / PAGE_SIZE))
			const gotoPage = (n) => setPage(Math.min(Math.max(0, n), pageCount - 1))
			const M = {
				row: { border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', borderRadius: '10px', padding: '12px', marginTop: '10px' },
				k: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)', marginBottom: '4px' },
				v: { fontSize: '12.5px', lineHeight: '1.75', wordBreak: 'break-all' },
				mono: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '11.5px' }
			}
			// ── 发布记录卡片样式（2026-12-10 换）──
			//
			// 和「我的创作」的卡片（D.card*）形状对齐，但**不复用那个对象**：
			// 两个组件各在自己的作用域里，跨组件引用样式对象会把两者绑死，
			// 以后改其中一处就会被另一处牵连。
			const P = {
				cardGrid: {
					display: 'grid', gap: '16px',
					gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))',
					alignItems: 'stretch'
				},
				card: {
					display: 'flex', flexDirection: 'column', height: '100%',
					background: 'var(--dsw-alias-bg-layer-1)',
					border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 12%, transparent)',
					borderRadius: '13px', overflow: 'hidden', cursor: 'pointer',
					transition: 'box-shadow .18s, transform .18s, border-color .18s'
				},
				coverWrap: { position: 'relative', width: '100%', aspectRatio: '16 / 9', overflow: 'hidden', background: 'var(--dsw-alias-bg-layer-2, rgba(0,0,0,.03))' },
				coverImg: { width: '100%', height: '100%', objectFit: 'cover', display: 'block' },
				noCover: {
					width: '100%', height: '100%',
					display: 'flex', flexDirection: 'column',
					alignItems: 'center', justifyContent: 'center', gap: '6px',
					color: 'rgba(0,0,0,.28)'
				},
				nc1: { background: 'linear-gradient(135deg,#dcd6f7,#c7bfee)' },
				nc2: { background: 'linear-gradient(135deg,#d7e8e0,#bcd9cc)' },
				nc3: { background: 'linear-gradient(135deg,#f5e0d3,#edd0bd)' },
				nc4: { background: 'linear-gradient(135deg,#dbe4f0,#c2d2e6)' },
				nc5: { background: 'linear-gradient(135deg,#eee2ef,#ddcbe0)' },
				nc6: { background: 'linear-gradient(135deg,#e9ead9,#d6d8bd)' },
				noCoverHint: {
					fontSize: '10.5px', padding: '2px 9px', borderRadius: '999px',
					background: 'rgba(255,255,255,.6)', color: 'rgba(0,0,0,.42)'
				},
				statusBadge: {
					position: 'absolute', top: '8px', right: '8px', zIndex: 2,
					padding: '2px 9px', borderRadius: '999px', fontSize: '10.5px', fontWeight: 600
				},
				'sb-ok': { background: 'rgba(232,246,236,.95)', color: '#1a7f37' },
				'sb-done': { background: 'rgba(226,238,250,.95)', color: '#0b5aa8' },
				'sb-fail': { background: 'rgba(253,234,234,.95)', color: '#c0392b' },
				'sb-wait': { background: 'rgba(253,246,232,.95)', color: '#b54708' },
				stripe: { height: '3px', flex: '0 0 auto' },
				'st-ok': { background: 'linear-gradient(90deg,#1a7f37,#54ab74)' },
				'st-done': { background: 'linear-gradient(90deg,#0b6aa8,#4f9bd6)' },
				'st-fail': { background: 'linear-gradient(90deg,#c0392b,#e0705f)' },
				'st-wait': { background: 'linear-gradient(90deg,#b54708,#e0913f)' },
				body: {
					padding: '11px 13px 10px', display: 'flex', flexDirection: 'column',
					gap: '7px', flex: '1 1 auto'
				},
				titleRow: { display: 'flex', alignItems: 'flex-start', gap: '8px' },
				title: {
					flex: '1 1 auto', fontSize: '13.5px', fontWeight: 700, lineHeight: 1.5,
					display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical',
					overflow: 'hidden'
				},
				idText: {
					flex: '0 0 auto', fontSize: '10.5px', paddingTop: '4px', marginLeft: '4px',
					color: 'var(--dsw-alias-label-secondary)', opacity: .7,
					fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace'
				},
				source: {
					fontSize: '11.5px', lineHeight: 1.5, overflow: 'hidden',
					textOverflow: 'ellipsis', whiteSpace: 'nowrap'
				},
				badgeRow: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' },
				b: { padding: '2px 9px', borderRadius: '999px', fontSize: '10.5px', fontWeight: 600 },
				'method-draft': { background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent)', color: 'var(--dsw-alias-label-secondary)' },
				'method-pub': { background: 'rgba(238,246,255,.9)', color: '#0b5aa8' },
				'b-ok': { background: 'rgba(232,246,236,.9)', color: '#1a7f37' },
				'b-done': { background: 'rgba(226,238,250,.9)', color: '#0b5aa8' },
				'b-fail': { background: 'rgba(253,234,234,.9)', color: '#c0392b' },
				'b-wait': { background: 'rgba(253,246,232,.9)', color: '#b54708' },
				meta: {
					display: 'flex', alignItems: 'center', gap: '7px', flexWrap: 'wrap',
					fontSize: '11px', color: 'var(--dsw-alias-label-secondary)',
					marginTop: 'auto', paddingTop: '2px'
				},
				tagChip: {
					padding: '1px 7px', borderRadius: '5px', fontSize: '10px',
					background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 7%, transparent)'
				},
				metaDot: {
					width: '2px', height: '2px', borderRadius: '50%',
					background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 26%, transparent)'
				},
				actions: {
					display: 'flex', alignItems: 'center', gap: '2px',
					padding: '7px 9px', marginTop: 'auto',
					borderTop: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 9%, transparent)'
				}
			}
			return h('div', { style: { display: 'flex', flexDirection: 'column', minHeight: 0, flex: '1 1 auto', position: 'relative' } },
				h('div', { style: S.head },
					h('h1', { style: S.h1 }, '发布管理'),
					h('p', { style: S.sub }, props.loading
						? '正在读取…'
						: '共 ' + pubs.length + ' 条记录。'
							+ '注意：方式『进草稿箱』只是提交到微信草稿箱，读者看不到；『群发』才是发出去。')),
				h('div', { style: S.body },
					props.error ? h('div', { style: S.err }, '数据层不可用：' + props.error) : null,
					pubs.length === 0 && !props.loading
						? h('div', { style: S.placeholder }, '还没有发布记录。到「我的创作」把稿子推进到「已配图」，再点【入草稿箱】。')
						: h('div', { style: P.cardGrid },
							pageRows.map((r) => {
								// ── 发布记录卡片（2026-12-10 换）──
								//
								// 原来 9 列表格。发布记录只有 9 条、字段又少，
								// 表格的横线和列宽白占地方，还不如卡片一屏看全。
								//
								// 封面从关联的草稿取（draft_path + cover 拼出 asset URL）。
								// 实测 9 条里 6 条有真封面 —— 这些稿子走过完整发布流程，
								// 配图环节都做过了，所以比例远高于「我的创作」里那些半成品。
								const cov = coverUrl({ cover: r.cover, path: r.draft_path })
								const mCls = r.method === 'published' ? 'method-pub' : 'method-draft'
								const sCls = r.status === 'published' ? 'b-ok'
									: r.status === 'failed' ? 'b-fail'
										: r.status === 'pending' ? 'b-wait' : 'b-done'
								// 顶部色条：一眼看出这批上传成功没成功
								const stripeCls = r.status === 'published' ? 'st-ok'
									: r.status === 'failed' ? 'st-fail'
										: r.status === 'pending' ? 'st-wait' : 'st-done'
								const ncCls = 'nc' + ((Number(r.id) || 0) % 6 + 1)
								const srcText = sourceTextOf(r)
								const isTheme = r.source_kind === 'theme'

								return h('div', {
									key: 'pub' + r.id, style: P.card,
									title: r.draft_id ? '点击查看全文' : '这条记录没有关联草稿',
									onClick: () => { if (r.draft_id && props.onViewArticle) props.onViewArticle(r) }
								},
									// 封面
									h('div', { style: P.coverWrap },
										cov
											? h('img', {
												src: cov, style: P.coverImg, alt: r.draft_title || '封面',
												loading: 'lazy',
												onError: (e) => {
													// 文件丢了就退回渐变占位，不要留个裂图角标
													e.currentTarget.style.display = 'none'
													const box = e.currentTarget.parentNode
													if (box) box.classList.add(ncCls)
												}
											})
											: h('div', { style: Object.assign({}, P.noCover, P[ncCls]) },
												h('svg', {
													viewBox: '0 0 24 24', width: 26, height: 26,
													fill: 'none', stroke: 'currentColor', strokeWidth: 1.4,
													strokeLinecap: 'round', strokeLinejoin: 'round'
												},
													h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 2 }),
													h('circle', { cx: 8.5, cy: 9.5, r: 1.4 }),
													h('path', { d: 'M21 16l-5-5L5 20' })),
												h('div', { style: P.noCoverHint }, '无封面'),
												h('div', { style: { flex: '1 1 auto' } })),
										h('div', {
											style: Object.assign({}, P.statusBadge, P[
												r.status === 'published' ? 'sb-ok'
													: r.status === 'failed' ? 'sb-fail'
														: r.status === 'pending' ? 'sb-wait' : 'sb-done'])
										}, PUB_STATUS[r.status] || r.status || '—')),

									h('div', { style: Object.assign({}, P.stripe, P[stripeCls]) }),

									// 正文
									h('div', { style: P.body },
										h('div', { style: P.titleRow },
											h('div', { style: P.title },
												r.draft_title || ('草稿 #' + (r.draft_id ?? '—'))),
											h('div', { style: P.idText }, '#' + r.id)),
										h('div', { style: P.source },
											h('span', { style: { color: 'var(--dsw-alias-label-secondary)', opacity: .7 } }, '来源｜'),
											h('span', {
												title: isTheme ? '这条没有挂采集素材，显示的是主题' : srcText
											}, srcText || '—')),
										h('div', { style: P.badgeRow },
											h('span', { style: Object.assign({}, P.b, P[mCls]) },
												PUB_METHOD[r.method] || r.method || '—'),
											// 方式与状态的组合一开始就够看，重复的状态不再写一遍
											null),
										h('div', { style: P.meta },
											r.track ? h('span', { style: P.tagChip }, r.track) : null,
											h('span', null, r.account || '—'),
											h('span', { style: P.metaDot }),
											h('span', { title: r.created_at || '' }, (r.created_at || '').slice(5, 16) || '—'))),

									// 操作
									h('div', { style: P.actions, onClick: (e) => e.stopPropagation() },
										cardIconBtn('fulltext',
											r.draft_id ? '打开这篇文章的全文' : '这条记录没有关联草稿，看不到正文',
											() => props.onViewArticle && props.onViewArticle(r),
											{ disabled: !r.draft_id }))
								)
							})),
					// 翻页条：只有一页时不渲染
					pageCount > 1
						? h('div', {
							style: {
								display: 'flex', gap: '8px', alignItems: 'center',
								justifyContent: 'center', padding: '12px 0 4px',
								fontSize: '12.5px', color: 'var(--dsw-alias-label-secondary)'
							}
						},
							h('button', {
								type: 'button', disabled: page === 0,
								style: Object.assign({}, S.mini, page === 0 ? { opacity: .45 } : null),
								onClick: () => gotoPage(page - 1)
							}, '上一页'),
							h('span', null, '第 ' + (page + 1) + ' / ' + pageCount + ' 页 · 共 ' + pubs.length + ' 条'),
							h('button', {
								type: 'button', disabled: page >= pageCount - 1,
								style: Object.assign({}, S.mini, page >= pageCount - 1 ? { opacity: .45 } : null),
								onClick: () => gotoPage(page + 1)
							}, '下一页'))
						: null
				),

				sel ? h('div', { style: S.drawer },
					h('button', { style: S.close, type: 'button', onClick: () => props.onOpen(null), title: '关闭' }, '✕'),
					h('div', { style: S.drawerHead },
						h('h2', { style: { margin: 0, fontSize: '16.5px', fontWeight: 650 } }, sel.draft_title || ('草稿 #' + sel.draft_id)),
						sel.draft_id ? h('button', {
							style: Object.assign({}, S.mini, { marginTop: '8px' }),
							type: 'button',
							onClick: () => props.onViewArticle && props.onViewArticle(sel)
						}, '查看全文') : null,
						h('div', { style: { marginTop: '8px', display: 'flex', gap: '6px', flexWrap: 'wrap' } },
							h('span', { style: S.tag }, PUB_METHOD[sel.method] || sel.method || '—'),
							h('span', { style: S.tag }, PUB_STATUS[sel.status] || sel.status || '—'),
							h('span', { style: S.tag }, sel.account || '未记账号'))),
					h('div', { style: S.drawerBody },
						h('div', { style: S.block },
							h('div', { style: S.blockTitle }, '来源'),
							h('div', { style: M.v }, sourceTextOf(sel) || '（无来源）'),
							h('div', { style: M.k }, [sel.source_platform || '', sel.track || ''].filter(Boolean).join(' · ')
								+ '｜选题 key ' + (sel.topic_source_key || '—'))),
						h('div', { style: S.block },
							h('div', { style: S.blockTitle }, '微信 media_id'),
							h('div', { style: Object.assign({}, M.v, M.mono) }, sel.wechat_media_id || '（无）'),
							sel.wechat_media_id
								? h('button', {
									style: S.btn, type: 'button',
									onClick: () => copyText(sel.wechat_media_id, () => props.onToast('已复制 media_id'))
								}, '复制 media_id')
								: null,
							h('div', { style: Object.assign({}, M.k, { marginTop: '8px' }) },
								sel.method === 'draft'
									? '这是草稿箱凭证。要真正发出，需再执行 publish.py publish <media_id>。'
									: '这是已发布凭证。')),
						h('div', { style: S.block },
							h('div', { style: S.blockTitle }, '备注'),
							h('div', { style: M.v }, sel.note || '（无）')),
						h('div', { style: S.block },
							h('div', { style: S.blockTitle }, '时间'),
							h('div', { style: M.k }, '创建 ' + (sel.created_at || '—')
								+ '｜发布 ' + (sel.published_at || '—'))))
					) : null
			)
		}

		// ── 只读列表（创作库 / 发布管理） ──
		function ReadOnlyList(props) {
			return h('div', { style: S.body },
				h('div', { style: S.head }, h('h1', { style: S.h1 }, props.title),
					h('p', { style: S.sub }, props.loading ? '正在读取 SQLite…'
						: '共 ' + (props.rows || []).length + ' 条。')),
				props.error ? h('div', { style: S.err }, '数据层不可用：' + props.error) : null,
				(props.rows || []).length === 0
					? h('div', { style: S.placeholder }, props.emptyHint || '（空）')
					: h('div', { style: S.wrap },
						h('table', { style: S.table },
							h('thead', null, h('tr', null, props.cols.map((c) => h('th', { key: c.key, style: S.th }, c.label)))),
							h('tbody', null, props.rows.map((r) => h('tr', { key: r.id },
								props.cols.map((c) => h('td', { key: c.key, style: S.td }, String(r[c.key] ?? '—')))))))
					)
			)
		}

		// ── 工作台视图 ──
		// ══════════════════════════════════════════════════════════════
		// 生图工作台
		//
		// 画廊（handraw-style 的 gallery/index.html）是只读的静态浏览页：
		// 筛选、看大图、复制提示词。这里把同一批数据搬进面板，并补上画廊没有的三件事：
		//   ① 选中的风格/图型/色卡能带到生成页，不用手工复制粘贴编号
		//   ② 编号参考图自动垫进生图接口（预研结论：这是「画法经济性」类风格的必要条件）
		//   ③ 生成物落库，可回看、可重跑
		//
		// 数据来源与画廊同一份：references/styles.json / layouts.json / colors.json。
		// 路径换算只在 image-gen.py 里做，前端不做二次解析。
		// ══════════════════════════════════════════════════════════════
		const IS = {
			// 视图容器的固定写法：**必须** minHeight:0 + flex:1 1 auto。
			// S.page 是 height:100% 的列向 flex，中间这层不给约束就会被内容撑开、
			// 内层 S.body 的 overflow:auto 拿不到有界高度 —— 表现就是整页滚不动。
			flexCol: { display: 'flex', flexDirection: 'column', minHeight: 0, flex: '1 1 auto', position: 'relative' },
			subTabs: { display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '10px' },
			grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(164px, 1fr))', gap: '11px', marginTop: '12px', background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 5%, transparent)', borderRadius: '14px', padding: '14px' },
			card: { border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', borderRadius: '10px', padding: '8px', background: 'var(--dsw-alias-bg-layer-1)', color: 'inherit', font: 'inherit', cursor: 'pointer', textAlign: 'left', display: 'flex', flexDirection: 'column', gap: '6px' },
			cardOn: { borderColor: 'var(--dsw-alias-brand-primary, var(--dsw-alias-label-primary))', boxShadow: '0 0 0 1px var(--dsw-alias-brand-primary, var(--dsw-alias-label-primary)) inset' },
			thumb: { width: '100%', aspectRatio: '1 / 1', objectFit: 'cover', borderRadius: '7px', background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent)', display: 'block' },
			name: { fontSize: '12.5px', fontWeight: 600, lineHeight: '1.35', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' },
			meta: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)', lineHeight: '1.45', wordBreak: 'break-word' },
			idBadge: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '10.5px', color: 'var(--dsw-alias-label-secondary)' },
			row: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' },
			field: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: '132px' },
			label: { fontSize: '11.5px', color: 'var(--dsw-alias-label-secondary)' },
			select: { padding: '6px 9px', borderRadius: '8px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', background: 'var(--dsw-alias-bg-layer-1)', color: 'inherit', font: 'inherit' },
			primary: { padding: '7px 16px', borderRadius: '8px', border: '1px solid var(--dsw-alias-brand-primary, var(--dsw-alias-label-primary))', background: 'var(--dsw-alias-brand-primary, var(--dsw-alias-label-primary))', color: 'var(--dsw-alias-bg-layer-1)', font: 'inherit', fontWeight: 650, cursor: 'pointer' },
			primaryOff: { opacity: .45, cursor: 'default' },
			pill: { fontSize: '11px', padding: '2px 9px', borderRadius: '999px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', background: 'transparent', color: 'inherit', font: 'inherit', cursor: 'pointer' },
			pillOn: { borderColor: 'var(--dsw-alias-label-primary)', fontWeight: 650 },
			stat: { flex: '1 1 0', minWidth: 0, border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', borderRadius: '9px', padding: '9px 12px' },
			statN: { fontSize: '17px', fontWeight: 700, fontVariantNumeric: 'tabular-nums' },
			statL: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' },
			jrow: { display: 'flex', gap: '10px', alignItems: 'baseline', padding: '8px 0', borderBottom: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', fontSize: '12px' },
			code: { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '11.5px', padding: '2px 8px', borderRadius: '6px', background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent)', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', whiteSpace: 'nowrap' },
			// ── 生成工作室：左表单 + 右预览（对齐参考产品的交互范式）──
			overlay: { position: 'fixed', inset: 0, zIndex: 55, background: 'rgba(0,0,0,0.62)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '22px' },
			overlayCard: { background: 'var(--dsw-alias-bg-layer-1)', borderRadius: '12px', maxWidth: '1000px', width: '100%', maxHeight: '88vh', overflowY: 'auto', padding: '18px', boxShadow: '0 24px 70px rgba(0,0,0,0.42)' },
			badgeOn: { position: 'absolute', top: '6px', left: '6px', background: 'rgba(0,0,0,0.68)', color: '#fff', borderRadius: '999px', padding: '1px 8px', fontSize: '11px', fontWeight: 600 },
			studio: { display: 'flex', flex: '1 1 auto', minHeight: 0 },
			// 左右配比：表单列给足宽度（里面有三列选择卡、情绪 chip、分镜步进器，
			// 470px 会把它们挤成两行），但**让它在窄窗口能缩**：clamp 而不是写死，
			// 否则窗口一小表单列就吃掉预览。
			formCol: { flex: '0 0 clamp(470px, 40%, 700px)', minHeight: 0, overflowY: 'auto', borderRight: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', padding: '14px 16px 20px', display: 'flex', flexDirection: 'column', gap: '11px' },
			previewCol: { flex: '1 1 0', minWidth: 0, minHeight: 0, overflowY: 'auto', padding: '14px 18px 22px', background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 2%, transparent)' },
			sec: { border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', borderRadius: '12px', padding: '11px 13px', background: 'var(--dsw-alias-bg-layer-1)' },
			secHead: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '9px', flexWrap: 'wrap' },
			secNo: { width: '20px', height: '20px', borderRadius: '50%', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: '11px', fontWeight: 700, background: 'var(--dsw-alias-brand-primary, var(--dsw-alias-label-primary))', color: 'var(--dsw-alias-bg-layer-1)', flex: '0 0 auto' },
			seg: { display: 'inline-flex', gap: '3px', padding: '3px', borderRadius: '9px', background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent)' },
			segBtn: { border: 0, borderRadius: '7px', padding: '5px 11px', font: 'inherit', fontSize: '12.5px', cursor: 'pointer', background: 'transparent', color: 'inherit' },
			segOn: { background: 'var(--dsw-alias-brand-primary, var(--dsw-alias-label-primary))', color: 'var(--dsw-alias-bg-layer-1)', fontWeight: 650 },
			chip: { border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', borderRadius: '999px', padding: '4px 11px', font: 'inherit', fontSize: '12px', cursor: 'pointer', background: 'transparent', color: 'inherit' },
			chipOn: { borderColor: 'var(--dsw-alias-brand-primary, var(--dsw-alias-label-primary))', background: 'color-mix(in srgb, var(--dsw-alias-brand-primary, var(--dsw-alias-label-primary)) 12%, transparent)', fontWeight: 650 },
			rowWrap: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' },
			// 选择卡：**竖长型**（缩略图 3:4）+ 等宽网格填满一行。
			// 之前是 flex 1 1 132px 配 62px 高的扁缩略图：三张一挤就换行，卡片比例也不统一。
			pickCard: { border: '1px dashed var(--dsw-alias-border-l1)', borderRadius: '10px', padding: '8px', cursor: 'pointer', background: 'transparent', color: 'inherit', font: 'inherit', textAlign: 'left', display: 'flex', flexDirection: 'column', gap: '5px', minWidth: 0 },
			pickThumb: { width: '100%', aspectRatio: '3 / 4', objectFit: 'cover', borderRadius: '7px', display: 'block', background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent)' },
			pickGrid: { display: 'grid', gap: '8px', alignItems: 'start' },
			stickBar: { position: 'sticky', bottom: 0, paddingTop: '12px', display: 'flex', gap: '8px', alignItems: 'center', background: 'linear-gradient(transparent, var(--dsw-alias-bg-layer-1) 36%)' },
			previewBox: { border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', borderRadius: '12px', background: 'var(--dsw-alias-bg-layer-1)', padding: '12px', marginBottom: '12px' },
			status: { fontSize: '10.5px', padding: '1px 8px', borderRadius: '999px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', whiteSpace: 'nowrap' }
		}
		const IS_STATUS_COLOR = {
			queued: 'var(--dsw-alias-label-secondary)',
			running: '#b76e00',
			done: '#1a7f37',
			failed: '#b42318'
		}
		const IS_STATUS_ZH = { queued: '排队', running: '生成中', done: '已完成', failed: '失败' }
		const ASSET_LABEL = { characters: '角色库', props: '道具库', scenes: '场景库' }

		function ImageStudio(props) {
			// 默认模块清单（props.modules 没传时才用）。
			// **不含「设置」**：设置已经提到外层 AppShell 顶部的一级 Tab 上，
			// 各子工作台里不该再有同一个入口 —— 两处都能进同一个页，
			// 用户会困惑「这两个设置有什么区别」，而且侧边栏会多出一条无用项。
			const MODULES = (props && props.modules) ||
				['漫图创作', '风格库', '图型库', '主色调', '角色资产库', '我的创作', '技能包']
			const [mod, setMod] = React.useState(MODULES[0])
			// 二级菜单展开状态（与 AppView 同一套 renderModMenu，见 menuForModules）
			const [menuOpen, setMenuOpen] = React.useState('')
			const [catalog, setCatalog] = React.useState(null)
			const [catError, setCatError] = React.useState('')
			const [group, setGroup] = React.useState('')
			const [q, setQ] = React.useState('')
			const [drawer, setDrawer] = React.useState(null)
			const [layoutDoc, setLayoutDoc] = React.useState(null)
			// 资产库（角色/道具/场景）：数据来自技能自带的 custom_library_manager，不落 SQLite
			const [assetLib, setAssetLib] = React.useState(null)
			const [assetCat, setAssetCat] = React.useState('characters')
			const [assetRefs, setAssetRefs] = React.useState([])      // 垫图（可多选：画风之外的角色/道具/场景）
			const [createMode, setCreateMode] = React.useState('one-shot')  // one-shot 一键生图 | stepwise 分步精修 | comic 漫画流
			// 漫画流：一段文案 → N 个分镜，各出一张图
			const [sourceText, setSourceText] = React.useState('')
			const [panelCount, setPanelCount] = React.useState(0)      // 0 = 自动（按段落数）
			const [seriesPreview, setSeriesPreview] = React.useState(null)  // 拆解预览（不落库）
			const [series, setSeries] = React.useState(null)           // 最近一次漫画流（含分镜与产出）
			const [seriesList, setSeriesList] = React.useState([])     // 全部漫画流（资产库按系列归组用）
			const [panelView, setPanelView] = React.useState(null)     // 分镜查看器：一个系列的全部图
			const [assetFilter, setAssetFilter] = React.useState('')   // 资产库筛选：'' | series | single | 出图模式
			const [previewJobId, setPreviewJobId] = React.useState(null)  // 渲染预览显示哪一次任务
			// 拍摄类型：领域来自技能包里的 couple-photo-orchestrator
			// （情侣 / 婚纱 / 家庭 / Cosplay 等专业人像摄影编排技能）。
			// ⚠️ 它本身是一套带确认关卡和状态文件的**多阶段编排流程**，不是一句提示词模板，
			// 所以这里只是把「拍摄类型」作为场景层约束写进提示词，**不等于实现了那个技能**。
			const PHOTO_TYPES = ['情侣', '婚纱', '个人写真', '亲子全家福', '古风汉服', '新中式',
				'复古港风', 'Cosplay', '旅行抓拍', '职场肖像']
			// 画面文字语言。**技能没有这个参数** —— prompt_style.py 的 `--language {auto,zh,en}`
			// 管的是「提示词自己用哪种语言写」（输出 zh 还是 en 的提示词），
			// 不是「画面里渲染出来的文字用哪种语言」。后者技能里没有任何规范，
			// 所以这是工作台叠的约束，走附加约束通道，界面上如实标注。
			//
			// 为什么必须有：一组详情图 6 张，模型会随机制中英文 ——
			// 出来就是中英混排，整组没法用（实测）。
			const TEXT_LANGS = [
				{ v: 'auto', label: '跟随文案', extra: '画面中出现的所有文字，一律使用与主题/商品信息相同的语言（主题是中文就用简体中文），不要中英混排' },
				{ v: 'zh', label: '简体中文', extra: '画面中出现的所有文字一律使用简体中文，不要出现英文单词或其他语言文字' },
				{ v: 'tw', label: '繁體中文', extra: '畫面中出現的所有文字一律使用繁體中文，不要出現簡體字、英文或其他語言文字' },
				{ v: 'en', label: 'English', extra: 'All text appearing in the image must be in English only; do not mix in any other language' },
				{ v: 'ms', label: '马来西亚语', extra: 'Semua teks dalam imej mesti dalam Bahasa Melayu sahaja. Jangan gunakan bahasa Inggeris, bahasa Cina atau bahasa lain.' },
				{ v: 'id', label: '印尼语', extra: 'Semua teks dalam gambar harus dalam Bahasa Indonesia saja. Jangan gunakan bahasa Inggris, bahasa Mandarin, atau bahasa lain.' },
				{ v: 'th', label: '泰语', extra: 'ข้อความทั้งหมดในภาพต้องเป็นภาษาไทยเท่านั้น ห้ามใช้ภาษาอังกฤษ ภาษาจีน หรือภาษาอื่น' },
				{ v: 'vi', label: '越南语', extra: 'Tất cả văn bản trong hình phải bằng tiếng Việt. Không dùng tiếng Anh, tiếng Trung hay ngôn ngữ khác.' },
				{ v: 'tl', label: '菲律宾语', extra: 'Ang lahat ng teksto sa larawan ay dapat nasa Tagalog lamang. Huwag gumamit ng Ingles, Tsino, o ibang wika.' },
				{ v: '', label: '不指定', extra: '' }
			]
			// 电商详情页的拆解配方。**每一项都是技能自带的 EC 图型编号与名称，不是我编的场景名** ——
			// 技能里那 24 个电商图型本身就是一套完整的详情页镜头表（主图 / 多角度 / 细节 / 包装 /
			// 卖点 / 功能演示 / 参数尺寸 / 材质解析 / 生活方式场景 / 人物使用 / 对比优势 / SKU差异 …）。
			// 按常规详情页图序取前 N 个即可。
			// 第 4 位 = 这张画面**要不要出现人物**。挂了人物参考图之后，这一位是必需的：
			// 模型拿到「1 张人物 + N 张商品图」时不会自己想"哪张该有人"，必须逐张告诉它。
			// 主图/细节/参数/包装是产品位，不该有人；场景/使用/上市这类才需要人。
			const EC_RECIPE = [
				['EC-001', '单品主图', '纯白/纯净背景，第一眼看清商品', 0],
				['EC-009', '生活方式场景图', '商品放在真实生活场景里', 1],
				['EC-005', '卖点标注图', '标注核心卖点', 0],
				['EC-003', '细节特写图', '材质与工艺特写', 0],
				['EC-007', '参数尺寸图', '尺寸与规格对比', 0],
				['EC-004', '包装/内容物图', '包装、套装与内容物', 0],
				['EC-010', '人物使用图', '同一个人正在使用该商品', 1],
				['EC-002', '多角度展示图', '多角度展示同一商品', 0],
				['EC-008', '材质/结构解析图', '拆解材质与结构', 0],
				['EC-013', '对比优势图', '与替代方案的差异', 0],
				['EC-017', '品质/工艺说明图', '品质与工艺', 0],
				['EC-021', '新品上市图', '新品上市主视觉，可含人物', 1]
			]
			const ecShots = (n) => EC_RECIPE.slice(0, Math.max(1, Math.min(n, EC_RECIPE.length)))
				.map(([layoutId, label, intent, person]) => ({ layoutId, label, intent, person: !!person }))
			// 商品信息的写法指引。**关键不是"格式"，而是"哪几张图会读哪一部分"** ——
			// 知道 EC-007 参数尺寸图要吃规格、EC-005 卖点图要吃卖点，才知道该写什么。
			const EC_INFO_FIELDS = [
				['品名 / 品类', '轻量保温杯', '全部（图片主体是什么，必须最先说清）'],
				['材质 / 成分', '316 不锈钢内胆，杯身磨砂，杯盖食品级 PP', '细节特写图 EC-003、材质解析 EC-008'],
				['规格 / 尺寸 / 重量', '500ml，高 21cm，直径 6.8cm，净重 280g', '参数尺寸图 EC-007、多角度 EC-002'],
				['核心卖点（3–5 条）', '24 小时保温 / 单手开盖 / 360° 防漏 / 杯底防滑', '卖点标注图 EC-005、对比优势 EC-013'],
				['使用场景', '通勤、办公室、健身房、户外徒步', '生活场景图 EC-009、多场景适用 EC-011'],
				['目标人群', '25–35 岁上班族、健身人群', '人物使用图 EC-010、内容种草 EC-023'],
				['款式 / 颜色', '雾蓝 / 燕麦白 / 墨绿 / 曜石黑', 'SKU 差异图 EC-014、主图 EC-001']
			]
			const EC_INFO_EXAMPLE = [
				'品名：轻量保温杯',
				'材质：316 不锈钢内胆，杯身磨砂喷砂，杯盖食品级 PP',
				'规格：500ml，高 21cm，直径 6.8cm，净重 280g',
				'卖点：24 小时保温 / 单手开盖 / 360° 防漏 / 杯底防滑硅胶',
				'场景：通勤、办公室、健身房、户外徒步',
				'人群：25–35 岁上班族、健身人群',
				'款式：雾蓝 / 燕麦白 / 墨绿 / 曜石黑'
			].join('\n')
			// 文字排布：**技能没有这个参数** —— 技能里的文字排布是靠「图型」表达的
			// （SC-004 上下双格图文分区卡、SC-005 气泡文字思考IP卡…），SKILL.md 只有一个固定的图文后缀。
			// 所以这里走「附加约束」通道，界面上也如实标注，不假装技能原生支持。
			const TEXT_LAYOUTS = [
				{ v: '', label: '技能默认', extra: '' },
				{ v: 'image-top-text-bottom', label: '图上字下',
				  extra: '画面占据上部，文字置于画面下方，文字与画面之间留出呼吸间距' },
				{ v: 'text-image-text', label: '字上图下',
				  extra: '文字分置画面上下：上方为标题、下方为文案，画面夹在中间' },
				{ v: 'caption', label: '旁白/标题',
				  extra: '文字作为旁白或标题直接融入画面构图，不画对话气泡' },
				{ v: 'bubble', label: '气泡对话',
				  extra: '台词画成对话气泡，气泡嵌入画面内部，气泡尾巴指向说话者' },
				{ v: 'no-text', label: '画面不出现文字',
				  extra: '画面中不要出现任何文字或字母' }
			]
			// 出图模式 = 六种场景，**每种带出自己的画幅比例**（模式与比例是对应的）。
			// 技能的「真模式」只有 pure-image / graphic-text 两种，所以只在这六种里映射；
			// 多出来的四个是工作台叠的场景层：画幅 + 留白 + 一条构图要求。
			const [outMode, setOutMode] = React.useState('pure-image')
			const [textLayout, setTextLayout] = React.useState('')    // 文字排布（走附加约束）
			const [textLang, setTextLang] = React.useState('auto')    // 画面文字语言（走附加约束）
			const [photoType, setPhotoType] = React.useState('')      // 拍摄类型（摄影模式，走附加约束）
			const [photoInput, setPhotoInput] = React.useState('')
			// 「本次上传」的商品图/临时参考图：**不进资产库**，只服务于当前这次生成
			const [uploads, setUploads] = React.useState([])
			const [uploadBusy, setUploadBusy] = React.useState(false)
			// 电商详情页多图：一次出「主图 / 场景 / 卖点 / 细节 / 参数…」一整组
			const [ecMulti, setEcMulti] = React.useState(false)
			const [ecCount, setEcCount] = React.useState(6)
			const [ecGuide, setEcGuide] = React.useState(false)      // 展开「商品信息怎么写」
			const [ratio, setRatio] = React.useState('')
			const [whitespace, setWhitespace] = React.useState('')
			const [moods, setMoods] = React.useState([])
			const [moodInput, setMoodInput] = React.useState('')      // 自定义情绪输入
			const [mountPath, setMountPath] = React.useState('')      // 图库目录挂载路径
			const [mountBusy, setMountBusy] = React.useState(false)
			const [libGen, setLibGen] = React.useState(null)          // 自建资产的独立生成抽屉
			const [decision, setDecision] = React.useState(null)      // 能力判定结果（预览后拿到，界面要展示原因）
			// 风格融合：角色视觉语言 × 场景视觉语言（技能包里是独立技能，独立拼装路径）
			const [fusionOn, setFusionOn] = React.useState(false)
			const [sceneStyle, setSceneStyle] = React.useState('')    // 编号（FA-018）或名称（写实）
			const [sceneName, setSceneName] = React.useState('')      // 场景风格的自定义名称输入
			const [lightbox, setLightbox] = React.useState(null)      // 放大预览：{src, title, sub}
			const [promptModal, setPromptModal] = React.useState(null)  // 提示词预览弹窗
			const [picker, setPicker] = React.useState(null)          // 打开的挑选抽屉：style|layout|color|assets
			const [pickQ, setPickQ] = React.useState('')              // 挑选器内的搜索
			const [pickGroup, setPickGroup] = React.useState('')      // 挑选器内的分类
			const [saveTarget, setSaveTarget] = React.useState(null)  // 待归档的生成物
			const [saveName, setSaveName] = React.useState('')
			const [saveCat, setSaveCat] = React.useState('characters')
			const [assetBusy, setAssetBusy] = React.useState(false)
			const [assetErr, setAssetErr] = React.useState('')
			const [sel, setSel] = React.useState({ style: null, color: null, layout: null })
			// ① **选择跨刷新保留**。`sel` 是内存状态，刷新就回到"未选" ——
			//    而用户以为选过了。这正是「我明明选了风格，却报 styleId required」的来源：
			//    选完风格后页面刷新过（改代码/切页面），选择静默丢失。
			//    只存 id，真正的对象等 catalog 加载回来后按 id 回填 ——
			//    存对象会在技能库更新后指向一个已经不存在的条目。
			const SEL_STORE_KEY = 'dsh-workbench:image-sel'
			const selWant = React.useRef((function () {
				try { return JSON.parse(window.localStorage.getItem(SEL_STORE_KEY) || '{}') || {} }
				catch (err) { return {} }
			})())
			React.useEffect(() => {
				const w = selWant.current
				if (!catalog || !w || (!w.style && !w.layout && !w.color)) return
				selWant.current = null            // 只回填一次，之后以用户操作为准
				setSel({
					style: (catalog.styles || []).find((x) => x.id === w.style) || null,
					layout: (catalog.layouts || []).find((x) => x.id === w.layout) || null,
					color: (catalog.colors || []).find((x) => x.id === w.color) || null
				})
			}, [catalog])
			React.useEffect(() => {
				try {
					window.localStorage.setItem(SEL_STORE_KEY, JSON.stringify({
						style: (sel.style && sel.style.id) || '',
						layout: (sel.layout && sel.layout.id) || '',
						color: (sel.color && sel.color.id) || ''
					}))
				} catch (err) { /* 存不了就算了，不影响本次使用 */ }
			}, [sel])
			// ② **"是否选了风格"只能有一个判定**。
			//    原来守卫用 `!sel.style`（对象真值）、后端用 `body.styleId`（id 字符串）。
			//    两者一旦不一致，用户就会看到后端那句冷冰冰的 styleId required，
			//    而不是客户端自己的引导 —— 一个条件两处写法，必然漂移。
			const styleReady = !!(sel.style && sel.style.id)
			const [theme, setTheme] = React.useState('')
			const [withRef, setWithRef] = React.useState(true)
			const [arms, setArms] = React.useState('ref')
			const [size, setSize] = React.useState('')
			const [jobs, setJobs] = React.useState([])
			const [assets, setAssets] = React.useState([])
			const [usage, setUsage] = React.useState(null)
			const [busy, setBusy] = React.useState(false)
			const [err, setErr] = React.useState('')
			const [toast, setToast] = React.useState('')

			// ⚠️ 这个 hook 的位置有两个约束，缺一不可：
			//   1. 必须在 **jobs / assets 声明之后** —— 它要从 jobs 算依赖（否则 TDZ 报错）；
			//   2. 必须在**组件中段的两个早期 return（catError / !catalog）之前** ——
			//      否则「首屏 catalog 未加载 → 提前返回」与「加载完成 → 全部执行」之间
			//      hook 数量会变，React 抛 #310 并卸载整棵子树 → 白屏。
			// 两条都踩过一次。再见到白屏，先确认它还在这个区间里。
			const [previewTick, setPreviewTick] = React.useState(0)
			// 主题润色：**结果先落地为待确认状态**，不直接写回 theme
			// （hook 位置同 previewTick 的两个约束：在 jobs 之后、早期 return 之前）
			const [polishBusy, setPolishBusy] = React.useState(false)
			const [polishResult, setPolishResult] = React.useState(null)
			// 智能分镜：分析中标记 + 已拆出的分镜。
			// **拆出的结果要留着给提交用** —— 只预览不落地的话，用户点「开始创作」
			// 时服务端会重跑一次，两次结果不一样（模型非确定性），预览等于白看。
			const [splitBusy, setSplitBusy] = React.useState(false)
			// 角色资产的「人物描述」弹层。数据来自工作台的旁挂文件
			// （workbench/asset-notes.json，由 assets 接口带下来）。
			const [assetDetail, setAssetDetail] = React.useState(null)
			const [smartPanels, setSmartPanels] = React.useState([])
			// 与 smartPanels 同长度同顺序。**分开存**而不是拼进画面描述 ——
			// 对白要不要画进格子是用户的选择，拼进去就再也拆不开了。
			const [smartDialogues, setSmartDialogues] = React.useState([])
			// 后期备注（滤镜、语速、配乐、重复几遍）。**不进出图提示词** ——
			// 它们不是画面内容，写进去只会让模型在图上画个滤镜图标之类的东西。
			const [smartNotes, setSmartNotes] = React.useState([])
			// 全片固定的人物外形（智能分镜提炼）。它会被并进系列的 constraint，
			// 每格共享 —— 不加角色资产时，这是防止「同一个人每格长得不一样」的兜底。
			const [smartCast, setSmartCast] = React.useState([])
			const [withDialogue, setWithDialogue] = React.useState(true)
			// ── 从文章拆解（封面 / 配图）──
			// drafts 只能在这里取：ImageStudio 是 makeApp 单独挂的一个视图，
			// AppView 的 drafts state 传不进来（它是另一个组件的内部状态）。
			const [drafts, setDrafts] = React.useState([])
			const [pickDraft, setPickDraft] = React.useState('')
			const [briefBusy, setBriefBusy] = React.useState(false)
			// 封面拆出来的多个候选（3 个不同角度）。点一个才写进主题框 ——
			// 直接塞最后一个等于替用户做了「哪句更适合当封面」这个判断，
			// 而这恰恰是他最想自己看一遍的地方。
			const [coverOpts, setCoverOpts] = React.useState([])
			// 选文章的弹窗（列表单选 + 按标题查 + 分页）。
			// 原来是个 <select>：文章一多就要滚很久，而且看不到封面和赛道，
			// 选错了得先选完才发现。
			const [draftPicker, setDraftPicker] = React.useState(false)
			const [draftQ, setDraftQ] = React.useState('')
			const [draftPage, setDraftPage] = React.useState(1)
			// 已经拆过的草稿 id。用来在换了文章之后提示「拆解结果还是上一篇的」——
			// 拆解结果直接写进主题框，用户很容易改完文章忘了再拆一次。
			const [briefFrom, setBriefFrom] = React.useState('')

			// ── 接收「从我的创作点制作封面」的跳转（2026-11-18）──
			//
			// 宿主的 selectPanel 没有参数通道，所以上一页把意图写进 JumpIntent 邮箱，
			// 这里挂载时读走。**必须清空**（JumpIntent.take 负责）——
			// 不清的话用户下次自己手动进绘图台，会莫名其妙又关联上上次那篇。
			//
			// 只在挂载时读一次：用户之后在本页改选文章，不该被这条意图覆盖回去。
			React.useEffect(() => {
				const it = JumpIntent.take('image')
				if (!it) return
				// 切到「文章封面」模式：意图是「做封面」，不是「随便画一张」。
				// 只设 pickDraft 不设 outMode 的话，用户进来看到的是纯图模式，
				// 关联了文章却没进入封面路径，还得自己再点一次模式。
				if (it.mod) setMod(it.mod)
				setOutMode('article-cover')
				setPickDraft(it.draftId)
				setBriefFrom('')
				setCoverOpts([])
				// flash 在本组件后面才定义（const，有 TDZ），所以延迟到下一轮事件循环。
				// 用 setTimeout 而不是直接调用：直接调会踩暂时性死区，整个面板白屏。
				setTimeout(() => flash('已关联文章 #' + it.draftId + '，点「一键拆解封面」开始'), 60)
			}, [])
			const previewBusy = !!(previewJobId && jobs.some((j) => j.id === previewJobId
				&& (j.status === 'queued' || j.status === 'running')))
			React.useEffect(() => {
				if (!previewBusy) return undefined
				const t = window.setInterval(() => setPreviewTick((x) => x + 1), 1000)
				return () => window.clearInterval(t)
			}, [previewBusy])

			const flash = (m) => { setToast(m); window.setTimeout(() => setToast(''), 2600) }

			// 文章列表：只在「文章封面 / 文章插图」两种模式下需要，进面板时取一次。
			// 不复用 AppView 的 drafts —— 那是另一个组件的 state，ImageStudio 是独立视图。
			const reloadDrafts = React.useCallback(async () => {
				try {
					const d = await apiGet('/api/workbench/drafts')
					setDrafts(Array.isArray(d.drafts) ? d.drafts : [])
				} catch { /* 取不到就当没有文章可选，不影响普通出图 */ }
			}, [])
			React.useEffect(() => { reloadDrafts() }, [reloadDrafts])

			// 只列**正文已经生成完**的稿子（formatted 及之后）。
			// 配图/封面本来就能重做多版，所以「已配过图」不设门槛；
			// 排除的只是还没定稿的那几档 —— 那时正文还会改，现在做的封面改完就不作数了。
			// 判据与后端 articleReady 保持一致（状态是单向推进的，按「formatted 之后」判）。
			const ARTICLE_READY_STAGES = ['formatted', 'illustrated', 'draftbox']
			const pickDrafts = drafts.filter((d) =>
				ARTICLE_READY_STAGES.indexOf(String(d.status || '')) >= 0)

			// 草稿阶段的中文名。和 IS_STATUS_ZH（生图任务状态）不是一回事，
			// 前者是草稿流程（formatted/illustrated…），后者是图片任务（queued/running…），
			// 混用会把 illustrated 显示成空。
			const DRAFT_STAGE_ZH = {
				queued: '排队中', draft: '初稿', polished: '已打磨', reviewed: '已审稿',
				formatted: '已排版', illustrated: '已配图', draftbox: '已入草稿箱'
			}

			// 弹窗列表：按标题查（也匹配 id，改稿时常常只记得编号）
			const DRAFT_PAGE_SIZE = 8
			const draftQTrim = draftQ.trim().toLowerCase()
			const draftFiltered = draftQTrim
				? pickDrafts.filter((d) =>
					String(d.title || '').toLowerCase().includes(draftQTrim)
					|| String(d.id) === draftQTrim
					|| ('#' + d.id) === draftQTrim)
				: pickDrafts
			const draftPages = Math.max(1, Math.ceil(draftFiltered.length / DRAFT_PAGE_SIZE))
			// 搜出新结果时把页码拉回范围：不然停在空白的第 3 页，看起来像没搜到
			const draftPageSafe = Math.min(draftPage, draftPages)
			const draftRows = draftFiltered.slice(
				(draftPageSafe - 1) * DRAFT_PAGE_SIZE, draftPageSafe * DRAFT_PAGE_SIZE)
			const pickedDraftObj = pickDrafts.find((d) => String(d.id) === String(pickDraft)) || null

			// 拆解完成后把「分镜数」同步成实际拆出的镜数。
			//
			// 为什么必须同步：分镜数是**提交时的真实依据**（create 会按它决定拆几镜），
			// 而拆解给出的是内容的实际镜数。两者不一致时，用户看到裂板上是 4 镜，
			// 提交却按「自动」再算一遍 —— 可能变成 6 镜，预览与实出对不上。
			// 而且「自动」这个状态在拆完之后就不该保留了：内容已经确定，镜数也该确定。
			//
			// 注意 settle 一下：produced 可能是 0（内容太短拆不出），那就保持原样不动，
			// 不要把分镜数设成 0（0 在语义上是「自动」，会悄悄改变下次拆解的行为）。
			//
			// **必须定义在所有使用点之前**：const 有暂时性死区，
			// 声明前访问会抛 ReferenceError，整个面板白屏（check-tdz.py 会报）。
			const syncPanelCount = (produced) => {
				const n = Number(produced) || 0
				if (n > 0) setPanelCount(Math.min(24, n))
			}

			// 封面拆解：结果直接写进主题框（或候选列表），写完由用户自己点生成。
			const doArticleBrief = async (smart) => {
				const id = String(pickDraft || '')
				if (!id) { flash('先选一篇文章'); return }
				setBriefBusy(true)
				try {
					if (outMode === 'article-illustration') {
						// 配图：选文章 → 自动拆 N 个分镜，走 series 那条多图链路。
						// 有草稿就交给服务端读正文（draftId），不用把整篇塞进请求体。
						const d = await apiPost('/api/workbench/image-series',
							{ action: 'preview', draftId: id, count: panelCount, smart: !!smart })
						if (!d.ok) throw new Error(d.error || '拆解失败')
						const ps = d.panels || []
						setSeriesPreview(d)
						setSmartPanels(ps)
						setSmartDialogues(d.dialogues || [])
						setSmartNotes(d.notes || [])
						setSmartCast(d.cast || [])
						// 主题框也填一份：单图模式下它是「画面主题与内容」，
						// 分镜模式下它是「漫画文案（按空行分段）」—— 每镜一段正好就是它要的格式。
						setSourceText(ps.join('\n\n'))
						setBriefFrom(id)
						const m = d.meta || {}
						// 拆完就把镜数定下来 —— 否则「分镜数」还停在「自动」，
						// 用户得手动点加减号改，而且提交时会按「自动」重算，跟刚拆的对不上。
						syncPanelCount(ps.length || m.produced)
						flash('拆出 ' + ps.length + ' 个分镜，已写入下方文案框' +
							(m.short ? '（想更多用「AI 智能分镜」）' : ''))
					} else {
						// 封面：读整篇 → 3 个不同角度的画面 → 列出来让用户点一个。
						// **不自动填进主题框**：选哪句是创作判断，替他选了，
						// 后面出图不满意就说不清是模型画得差还是选题材选歪了。
						const d = await apiPost('/api/workbench/image-jobs',
							{ action: 'article-brief', draftId: id })
						if (!d.ok) throw new Error(d.error || '拆解失败')
						const opts = Array.isArray(d.options) ? d.options.filter(Boolean) : []
						setCoverOpts(opts)
						setBriefFrom(id)
						flash('已按《' + (d.title || '这篇文章') + '》拆出 ' + opts.length +
							' 个封面方案，点一个填进主题框')
					}
				} catch (e) { flash(String((e && e.message) || e)) }
				finally { setBriefBusy(false) }
			}
			// 主题润色：拿到建议后**只放进 polishResult**，等用户点「用这个」才写回 theme。
			// 这是这个功能的核心约束 —— 自动替换会让用户以为"模型理解错了",
			// 而其实是他的输入在中途被换掉了。
			const doPolishTheme = async () => {
				if (!theme.trim()) { flash('先写点什么再润色'); return }
				setPolishBusy(true)
				try {
					const r = await apiPost('/api/workbench/image-jobs',
						{ action: 'polish-theme', theme: theme.trim() })
					if (!r.ok) throw new Error(r.error || '润色失败')
					if (!r.changed) { flash('模型认为这句不用改'); return }
					setPolishResult(r)
				} catch (e) {
					flash(String((e && e.message) || e))
				} finally { setPolishBusy(false) }
			}
			// 切模块时清掉筛选与搜索：四个画廊各自独立，条件串味会让人以为点错了库
			const goTab = (m) => { setMod(m); setQ(''); setGroup('') }

			React.useEffect(() => {
				let dead = false
				apiGet('/api/workbench/image-catalog').then((d) => {
					if (dead) return
					setCatalog(d)
					setCatError('')
				}).catch((e) => { if (!dead) setCatError(String((e && e.message) || e)) })
				return () => { dead = true }
			}, [])

			const reload = React.useCallback(async () => {
				try {
					const d = await apiGet('/api/workbench/image-jobs')
					setJobs(d.jobs || [])
					setAssets(d.assets || [])
					setUsage(d.usage || null)
					setErr('')
				} catch (e) {
					setErr(String((e && e.message) || e))
				}
			}, [])

			React.useEffect(() => { reload() }, [reload])

			// 选中风格就自动查能力判定 —— 这是「要不要垫图」的依据，不该藏在一个按钮后面
			React.useEffect(() => {
				if (!styleReady) { setDecision(null); return }
				let dead = false
				apiGet('/api/workbench/image-catalog?decision=' + encodeURIComponent(sel.style.id))
					.then((d) => { if (!dead && d && d.ok) setDecision(d) })
					.catch(() => { /* 判定拿不到不影响主流程 */ })
				return () => { dead = true }
			}, [sel.style])

			// ── 资产库（角色 / 道具 / 场景）──
			//   数据源是技能自带的 custom_library_manager（外部图库目录 + library.json），
			//   所以不缓存、不走 SQLite；init / save 都是转发给它。
			const reloadAssets = React.useCallback(async () => {
				try {
					const d = await apiGet('/api/workbench/image-assets')
					setAssetLib(d && d.ok ? d : null)
					setAssetErr(d && d.ok ? '' : ((d && d.error) || '读不到资产库'))
				} catch (e) {
					setAssetErr(String((e && e.message) || e))
				}
			}, [])

			React.useEffect(() => { reloadAssets() }, [reloadAssets])

			// 自建资产抽屉在等出图时，把结果接回来（不轮询接口，跟着全局 jobs/assets 走）
			React.useEffect(() => {
				setLibGen((cur) => {
					if (!cur || !cur.jobId) return cur
					const j = jobs.find((x) => x.id === cur.jobId)
					if (!j) return cur
					if (j.status === 'failed' && !cur.error) {
						return Object.assign({}, cur, { error: String(j.error || '生成失败') })
					}
					const a = assets.find((x) => x.job_id === j.id)
					// 同步**真实任务状态**：排队中 / 生成中 / 已完成。
					// 只写一句"生成中"会把「进程压根没起来」也盖住 —— 状态词就是诊断信息。
					if (a && cur.relPath !== a.rel_path) {
						return Object.assign({}, cur, { relPath: a.rel_path, jobStatus: j.status })
					}
					if (cur.jobStatus !== j.status) {
						return Object.assign({}, cur, { jobStatus: j.status })
					}
					return cur
				})
			}, [jobs, assets])

			// ── 漫画流 ──
			const reloadSeries = React.useCallback(async () => {
				try {
					const d = await apiGet('/api/workbench/image-series')
					const list = (d && d.seriesList) || []
					setSeriesList(list)
					setSeries(list[0] || null)
				} catch (e) { /* 拿不到系列不影响主流程 */ }
			}, [])
			React.useEffect(() => { reloadSeries() }, [reloadSeries])

			const doSplitPreview = async (smart) => {
				if (!sourceText.trim()) { flash('先贴文案'); return }
				if (smart) setSplitBusy(true)
				try {
					const d = await apiPost('/api/workbench/image-series',
						{ action: 'preview', sourceText, count: panelCount, smart: !!smart })
					if (!d.ok) throw new Error(d.error || '拆解失败')
					setSeriesPreview(d)
					// 智能分镜的结果**留下来**；确定性预览则清掉旧的，避免
					// 「看了确定性的、提交的却是上一次 AI 的」这种错配。
					setSmartPanels(smart ? (d.panels || []) : [])
					setSmartDialogues(smart ? (d.dialogues || []) : [])
					setSmartNotes(smart ? (d.notes || []) : [])
					setSmartCast(smart ? (d.cast || []) : [])
					const m = d.meta || {}
					// 拆完就把镜数定下来（见 syncPanelCount 的说明）
					syncPanelCount(m.produced)
					if (smart) flash('AI 拆出 ' + m.produced + ' 镜，点「开始创作」就用这一版')
					else if (m.short) flash('这段文字只能拆出 ' + m.produced + ' 镜（想更多用「AI 智能分镜」）')
					else flash('可拆 ' + m.produced + ' 镜')
				} catch (e) { flash(String((e && e.message) || e)) }
				finally { if (smart) setSplitBusy(false) }
			}

			// 角色垫图覆盖了哪些人物名。双向包含：资产叫「小勇」或「小勇正面」
			// 都能盖住 cast 里的「小勇」。短名（1 字）不参与反向包含，
			// 否则资产名「小」会把所有人都盖掉。
			// 注意保护要加在**资产名**上而不是角色名上：危险的是短资产名。
			const assetNamesCover = (name) => {
				const n = String(name || '').trim()
				if (!n) return false
				return assetRefs.some((r) => {
					const a = String(r.name || '').trim()
					if (!a) return false
					return a.includes(n) || (a.length >= 2 && n.includes(a))
				})
			}
			// 被角色垫图接管、因而不再注入文字描述的人物名（界面据此说明）
			const castCovered = smartCast.filter((c) => assetNamesCover(c.name))
			const castInjected = smartCast.filter((c) => !assetNamesCover(c.name))

			/**
			 * 出一组图（漫画流 / 电商多图 / 文章插图共用同一套「多图」链路）。
			 *
			 * 文章插图在这里合流而不是另开一条：拆出来的分镜、人物锚点、
			 * 并发出图、系列进度都是同一套东西，复制一份只会让两边慢慢走偏。
			 * 差别只有两点 —— 出处是某篇文章（draftId），以及出完要不要回写正文。
			 */
			const doComic = async () => {
				if (!styleReady) { flash('先选一个风格'); goTab('风格库'); return }
				const isArticle = outMode === 'article-illustration'
				// 文章插图模式下文案来源是那篇文章，不是手贴的框 —— 两处都认，
				// 但报错要说清该补哪个，不能一律「先贴漫画文案」。
				if (!isArticle && !sourceText.trim()) { flash('先贴漫画文案'); return }
				if (isArticle && !pickDraft && !smartPanels.length) {
					flash('先在「关联文章」里选一篇文章，点「一键拆分镜」')
					return
				}
				setBusy(true)
				try {
					// 有 AI 拆好的分镜就**显式传过去**，而不是让服务端再拆一次：
					// 再拆一次会得到不同的一版，预览与实出对不上。
					const base = isArticle
						? Object.assign({}, genPayload(), {
							// 文章插图：出处交给服务端读正文，不把整篇塞进请求体
							draftId: String(pickDraft || ''),
							illustrationWriteBack: true
						})
						: genPayload()
					const body = smartPanels.length
						? Object.assign({ action: 'create', count: smartPanels.length,
							// 原文一并带上：分镜虽已拆好，但原文是这一组图的出处，
							// 系列记录要留；电商多图那条路也是这么发的（sourceText + panels）。
							// 文章插图不传 —— 服务端按 draftId 读正文，重复传会撞命令行长度上限。
							sourceText: isArticle ? '' : sourceText,
							// 人物形象随系列下发，全片共用一份。
							// **已经用角色垫图锚定的人物要剔除** —— 图像优先。
							// 两者不一致时同时下发，模型收到的是互相矛盾的要求，
							// 只会随机偏向一边，比只用其中一个更糟。
							cast: smartCast.filter((c) => !assetNamesCover(c.name)),
							panels: smartPanels.map((t, i) => ({
								text: t,
								// 对白在这里按开关决定要不要并入画面描述。
								// 分开存在 state、合并在这一处 —— 只有这一个地方做决定。
								dialogue: (withDialogue && smartDialogues[i]) ? smartDialogues[i] : ''
							})) }, base)
						: Object.assign({ action: 'create', sourceText, count: panelCount }, base)
					const created = await apiPost('/api/workbench/image-series', body)
					if (!created.ok) throw new Error(created.error || '创建失败')
					const run = await apiPost('/api/workbench/image-series',
						{ action: 'run', seriesId: created.seriesId })
					if (!run.ok) throw new Error(run.error || '启动失败')
					// 并发出图（2026-11-16）：多镜不再一张一张排队，同时跑几路由设置页
					// 「批量出图并发数」决定（默认 3）。这里说清楚，用户看到进度是跳着来的不会以为出错。
					// 文章插图会**整组出完后自动回写正文**（见 run_series 末尾），
					// 所以提示里直接说明，免得用户以为还要再点一次。
					flash('已开始生成 ' + created.panelCount + (isArticle ? ' 张插图' : ' 镜') +
						'（一组 ' + created.panelCount + ' 张，按张计费；并发出图，进度会跳着完成'
						+ (isArticle ? '；整组出完会自动回写到文章，已有配图直接替换' : '') + '）')
					await reloadSeries()
					await reload()
				} catch (e) {
					flash(String((e && e.message) || e))
				} finally { setBusy(false) }
			}

			// 插图回写（**手动兜底**，正常不需要点）。
			// 整组出完时 run_series 会自动回写；这个按钮留着是为了两种情况：
			//   · 出图时草稿被改过、自动回写被跳过，想手动补一次；
			//   · 想用正文现有占位符重新对齐一遍。
			// 它同样会替换已有配图（img-* 先清后写 + finalize 覆盖 article.md），
			// 所以重复点不会产生重复图。
			const doIllustrateWriteBack = async () => {
				const id = String(pickDraft || '')
				if (!id) { flash('先选一篇文章'); return }
				setBusy(true)
				try {
					const r = await apiPost('/api/workbench/image-series',
						{ action: 'illustrate-writeback', draftId: id })
					if (!r.ok) throw new Error(r.error || '回写失败')
					flash('已把 ' + r.inserted + ' 张插图写回正文并重排版')
					await reloadDrafts()
				} catch (e) {
					flash(String((e && e.message) || e))
				} finally { setBusy(false) }
			}

			const libReady = !!(assetLib && assetLib.library && assetLib.library.initialized)
			const libDefaultDir = (assetLib && assetLib.library && assetLib.library.defaultDir) || ''

			/**
			 * 自建资产的**独立生成**（角色 / 道具 / 场景基准图）。
			 *
			 * 刻意**不跳去漫图创作**：这里要做的只是"出一张基准图"这一件事，
			 * 跳去另一个模块会把一条短链路拉长成两段（切页 → 填 6 个分组 → 回来 → 再存）。
			 * 所以原地开一个小抽屉走完闭环：填 → 生成 → 结果 → 存入本库。
			 *
			 * 字段按"够用就好"给：提示词、参考图（可选）、比例、风格（可选，不选则沿用
			 * 漫图创作里当前选中的那个 —— 提示词必须有风格，这是技能的硬要求）。
			 */
			const openLibGen = (catKey) => {
				const cat = (assetLib && assetLib.categories && assetLib.categories[catKey]) || {}
				setLibGen({
					catKey, name: '', prompt: '', ratio: '1:1',
					styleId: '',            // 留空 = 不依赖风格库
					upRel: '', upName: '', busy: false, uploadBusy: false,
					jobId: null, relPath: '', error: '', saved: '', saveErr: '',
					autoSave: true, startedAt: 0
				})
			}
			const libGenPatch = (patch) => setLibGen((cur) => Object.assign({}, cur, patch))
			// 比例：只写比例本身，不带「封面 / 贴图」这类业务名（那是场景，不是比例）。
			// 「智能」= 不指定画幅，交给接口用配置默认尺寸，提示词里也不写画幅行。
			const LIB_RATIOS = ['', '1:1', '3:4', '16:9', '4:3', '9:16', '2:3', '3:2', '21:9']
			// 用一个小方块画出比例形状：长边固定、短边按比例算 —— 比纯文字快得多
			const ratioShape = (v, active) => {
				const c = active ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)'
				if (!v) {
					return h('span', {
						style: {
							display: 'inline-block', width: '16px', height: '16px', borderRadius: '3px',
							border: '1.5px solid ' + c, position: 'relative'
						}
					}, h('span', {
						style: {
							position: 'absolute', left: '3px', top: '7px', width: '10px', height: '1.5px',
							background: c, transform: 'rotate(-45deg)', transformOrigin: 'left center'
						}
					}))
				}
				const parts = String(v).split(':').map(Number)
				const a = parts[0]
				const b = parts[1]
				let w = 18
				let hh = 18
				if (a && b) {
					if (a >= b) { w = 22; hh = Math.max(6, Math.round(22 * b / a)) }
					else { hh = 22; w = Math.max(6, Math.round(22 * a / b)) }
				}
				return h('span', {
					style: {
						display: 'inline-block', width: w + 'px', height: hh + 'px',
						borderRadius: '3px', border: '1.5px solid ' + c,
						background: active ? c : 'transparent'
					}
				})
			}
			const doLibGenUpload = async (e) => {
				const f = (e.target.files || [])[0]
				e.target.value = ''
				if (!f) return
				libGenPatch({ uploadBusy: true })
				try {
					const data = f.size <= 1.5 * 1024 * 1024
						? await fileToDataUrl(f)
						: (await shrinkImage(f, 1600)).data
					const r = await apiPost('/api/workbench/image-assets',
						{ action: 'upload', name: f.name, data })
					if (!r.ok) throw new Error(r.error || '上传失败')
					libGenPatch({ upRel: r.relPath, upName: r.name, uploadBusy: false })
				} catch (err) {
					libGenPatch({ uploadBusy: false })
					flash(String((err && err.message) || err))
				}
			}
			const doLibGen = async () => {
				if (!libGen) return
				if (!libGen.prompt.trim()) { flash('先填提示词'); return }
				const preset = ((assetLib && assetLib.categories[libGen.catKey])
					&& assetLib.categories[libGen.catKey].presetLayout) || ''
				libGenPatch({ busy: true, error: '', relPath: '', jobId: null, saved: '' })
				try {
					const enq = await apiPost('/api/workbench/image-jobs', {
						action: 'enqueue',
						theme: libGen.prompt.trim(),
						// **不依赖风格库**：基准图是拿来做垫图参考的，画风由后续真正出图时决定。
						// 后端有对应的最小拼装路径（build_bare_prompt），不会硬塞一个默认风格。
						noStyle: true,
						layoutId: preset, mode: 'pure-image',
						ratio: libGen.ratio, withRef: true,
						assetImgs: libGen.upRel ? [libGen.upRel] : []
					})
					if (!enq.ok) throw new Error(enq.error || '入队失败')
					// ⚠️ 生成是**两步**：enqueue 只写库，真正跑起来要靠 image-run 拉起后台进程。
					// 少了这一步，任务会永远停在 queued —— 界面上看着"已提交"，
					// 而模型那边一个请求都没有。这个坑我踩过一次。
					const run = await apiPost('/api/workbench/image-run', { jobId: enq.job.id })
					if (!run.ok) throw new Error(run.error || '启动失败')
					libGenPatch({ busy: false, jobId: enq.job.id, startedAt: Date.now() })
					flash('已提交生成（约 30–50 秒）')
					await reload()
				} catch (err) {
					libGenPatch({ busy: false, error: String((err && err.message) || err) })
				}
			}
			const saveLibGen = async () => {
				if (!libGen || !libGen.relPath) return
				if (!libGen.name.trim()) { flash('给这个资产起个名字'); return }
				try {
					const r = await apiPost('/api/workbench/image-assets', {
						action: 'save', category: libGen.catKey,
						name: libGen.name.trim(), relPath: libGen.relPath
					})
					if (!r.ok) throw new Error(r.error || '归档失败')
					libGenPatch({ saved: (r.entry && r.entry.id) || '已存入' })
					flash('已存入' + (ASSET_LABEL[libGen.catKey] || '资产库'))
					await reloadAssets()
				} catch (err) { flash(String((err && err.message) || err)) }
			}
			// 出图后**自动归档进本库** —— 用户点「生成」就是要往库里加东西，
			// 再让他手工点一次「存入」是多余的一步，而且很容易忘（忘了就等于白生成）。
			// 失败不自动重试（saveErr 做闸），避免出错时反复打接口。
			React.useEffect(() => {
				if (!libGen || !libGen.relPath || !libGen.autoSave) return
				if (libGen.saved || libGen.saveErr || !libReady) return
				const nm = (libGen.name || '').trim() || ('基准图-' + String(libGen.jobId || ''))
				const rel = libGen.relPath
				apiPost('/api/workbench/image-assets',
					{ action: 'save', category: libGen.catKey, name: nm, relPath: rel })
					.then((r) => {
						if (!r.ok) throw new Error(r.error || '归档失败')
						setLibGen((cur) => (cur && cur.relPath === rel)
							? Object.assign({}, cur, { saved: (r.entry && r.entry.id) || '已存入' }) : cur)
						flash('已自动存入' + (ASSET_LABEL[libGen.catKey] || '资产库'))
						return reloadAssets()
					})
					.catch((e) => {
						setLibGen((cur) => (cur && cur.relPath === rel)
							? Object.assign({}, cur, { saveErr: String((e && e.message) || e) }) : cur)
					})
			}, [libGen, libReady, reloadAssets])

			// 生成中的秒表：让「生成中」不是一个静止的方块，用户能看出它在走
			const [libGenTick, setLibGenTick] = React.useState(0)
			React.useEffect(() => {
				if (!libGen || !libGen.jobId || libGen.relPath || libGen.error) return undefined
				const t = window.setInterval(() => setLibGenTick((x) => x + 1), 1000)
				return () => window.clearInterval(t)
			}, [libGen])

			const doRemoveLibAsset = async (it, catKey) => {
				if (!window.confirm('从' + (ASSET_LABEL[catKey] || '资产库') + '删除这个资产？\n\n' +
					it.id + '　' + (it.name || '') +
					'\n\n图库目录里的文件会一并删除（由技能自带的 delete_asset 执行），不可恢复。')) return
				try {
					const r = await apiPost('/api/workbench/image-assets',
						{ action: 'remove', id: it.id })
					if (!r.ok) throw new Error(r.error || '删除失败')
					flash('已删除 ' + it.id)
					await reloadAssets()
				} catch (err) { flash(String((err && err.message) || err)) }
			}
			// 下载资产为 PNG。资产文件存的是 webp，这里用 canvas 重绘一遍再导出 PNG。
			// 同源请求不会污染 canvas，所以 toBlob 可用；用 Image + ObjectURL 而非
			// createImageBitmap，是为了兼容旧内核（下载是低频操作，不值得省这点代码）。
			const downloadPng = async (it) => {
				try {
					const res = await fetch(imgUrl(it))
					if (!res.ok) throw new Error('取图失败 HTTP ' + res.status)
					const srcUrl = URL.createObjectURL(await res.blob())
					const img = new Image()
					await new Promise((resolve, reject) => {
						img.onload = resolve
						img.onerror = () => reject(new Error('图片解码失败'))
						img.src = srcUrl
					})
					const cv = document.createElement('canvas')
					cv.width = img.naturalWidth
					cv.height = img.naturalHeight
					cv.getContext('2d').drawImage(img, 0, 0)
					URL.revokeObjectURL(srcUrl)
					const png = await new Promise((resolve) => cv.toBlob(resolve, 'image/png'))
					if (!png) throw new Error('PNG 编码失败')
					const outUrl = URL.createObjectURL(png)
					const a = document.createElement('a')
					a.href = outUrl
					a.download = (it.id || 'asset') + (it.name ? '-' + it.name : '') + '.png'
					document.body.appendChild(a)
					a.click()
					a.remove()
					setTimeout(() => URL.revokeObjectURL(outUrl), 5000)
					flash('已下载 PNG · ' + cv.width + '×' + cv.height)
				} catch (err) {
					flash('下载失败：' + String((err && err.message) || err))
				}
			}
			const doMount = async () => {
				const p = mountPath.trim() || libDefaultDir
				if (!p) { flash('请填一个图库目录'); return }
				setMountBusy(true)
				try {
					const r = await apiPost('/api/workbench/image-assets', { action: 'init', path: p })
					if (!r.ok) throw new Error(r.error || '挂载失败')
					flash('已挂载图库目录：' + ((r.library && r.library.dir) || p))
					setMountPath('')
					await reloadAssets()
				} catch (e) {
					flash(String((e && e.message) || e))
				} finally { setMountBusy(false) }
			}
			/**
			 * 图库目录挂载面板。
			 * 同一个小面板放在**两个用到自建资产的地方**（漫图创作的分组④、存入资产库的抽屉）——
			 * 之前这里只有一句「挂载入口在生成模块统一设置」，而那个入口从来没建过，
			 * 用户被卡在「存不进去、也不知道去哪挂」中间。**提示必须指向真实存在的东西。**
			 */
			const mountPanel = () => h('div', {
				style: {
					border: '1px dashed var(--dsw-alias-border-l1)', borderRadius: '10px',
					padding: '11px 12px', marginBottom: '9px',
					background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 3%, transparent)'
				}
			},
				h('div', { style: { fontSize: '12.5px', fontWeight: 650, marginBottom: '5px' } }, '第一步：挂载图库目录'),
				h('p', { style: Object.assign({}, IS.meta, { marginBottom: '8px' }) },
					'自建资产（角色 / 道具 / 场景）存在一个**外部图库目录**里，归档时会把图转成 webp 写进去、' +
					'同步镜像并刷新索引。目录还没挂载，所以「确认存入」用不了。填一个目录即可（不存在会自动创建）。'),
				h('div', { style: IS.rowWrap },
					h('input', {
						style: Object.assign({}, S.search, { marginTop: 0, maxWidth: '330px' }),
						value: mountPath,
						placeholder: libDefaultDir ? ('留空则用 ' + libDefaultDir) : '图库目录的绝对路径',
						onChange: (e) => setMountPath(e.target.value)
					}),
					h('button', {
						type: 'button',
						style: Object.assign({}, IS.primary, mountBusy ? IS.primaryOff : null),
						onClick: doMount
					}, mountBusy ? '挂载中…' : '挂载')))

			/**
			 * 上传前在浏览器里压一道。
			 * 手机拍的 / 相机导出的商品图动辄 4–8MB，base64 之后还要再涨三成 ——
			 * 既可能顶到请求体上限，也没必要：生图接口用不到 4000px。
			 *
			 * ⚠️ 导出格式要跟着源格式走：PNG 直接转 JPEG 会把透明底**填成黑色**
			 * （canvas 的透明像素在 JPEG 里是黑的），商品抠图就毁了。
			 * 所以 PNG 仍导 PNG（保透明），其余导 JPEG。
			 */
			const shrinkImage = (file, maxSide) => new Promise((res, rej) => {
				const url = URL.createObjectURL(file)
				const img = new Image()
				img.onload = () => {
					try {
						const scale = Math.min(1, maxSide / Math.max(img.width, img.height))
						const w = Math.max(1, Math.round(img.width * scale))
						const h = Math.max(1, Math.round(img.height * scale))
						const cv = document.createElement('canvas')
						cv.width = w
						cv.height = h
						cv.getContext('2d').drawImage(img, 0, 0, w, h)
						const isPng = /png/i.test(file.type)
						const data = isPng ? cv.toDataURL('image/png') : cv.toDataURL('image/jpeg', 0.9)
						URL.revokeObjectURL(url)
						res({ data, w, h, resized: scale < 1 })
					} catch (err) { URL.revokeObjectURL(url); rej(err) }
				}
				img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('图片解码失败')) }
				img.src = url
			})
			const fileToDataUrl = (f) => new Promise((res, rej) => {
				const r = new FileReader()
				r.onload = () => res(String(r.result))
				r.onerror = () => rej(new Error('读取文件失败'))
				r.readAsDataURL(f)
			})

			/**
			 * 本次上传参考图。
			 * 与「存入资产库」是**两件事**：这里只落盘到工作区临时目录，不进图库、不进索引、
			 * 不出现在挑选器里。电商单品图这种「就用这一次」的素材不该污染长期资产库。
			 */
			const onPickFiles = async (e) => {
				const files = Array.from(e.target.files || [])
				e.target.value = ''                    // 同一个文件连选两次也要能再次触发
				if (!files.length) return
				setUploadBusy(true)
				try {
					for (const f of files.slice(0, 6)) {
						if (!/^image\//.test(f.type)) continue
						// 小图原样传（保住原始格式与透明通道）；大图先压到 1600px 再传
						let data
						if (f.size <= 1.5 * 1024 * 1024) {
							data = await fileToDataUrl(f)
						} else {
							const s = await shrinkImage(f, 1600)
							data = s.data
						}
						const r = await apiPost('/api/workbench/image-assets',
							{ action: 'upload', name: f.name, data })
						if (!r.ok) throw new Error(r.error || '上传失败')
						setUploads((cur) => cur.concat([{ relPath: r.relPath, name: r.name, bytes: r.bytes }]))
					}
					flash('已加入本次参考图（不进资产库）')
				} catch (err) {
					flash(String((err && err.message) || err))
				} finally { setUploadBusy(false) }
			}

			const saveToLibrary = async () => {
				if (!saveTarget) return
				if (!libReady) { flash('先在下面挂载图库目录，才能存入自建资产'); return }
				const name = saveName.trim()
				if (!name) { flash('给这个资产起个名字'); return }
				setAssetBusy(true)
				try {
					const r = await apiPost('/api/workbench/image-assets',
						{ action: 'save', category: saveCat, name, relPath: saveTarget.rel_path })
					if (!r.ok) throw new Error(r.error || '归档失败')
					flash('已存入' + ASSET_LABEL[saveCat] + '：' + ((r.entry && r.entry.id) || ''))
					setSaveTarget(null)
					setSaveName('')
					await reloadAssets()
				} catch (e) {
					flash(String((e && e.message) || e))
				} finally { setAssetBusy(false) }
			}

			const useAsset = (it) => {
				setAssetRefs((cur) => {
					const hit = cur.some((x) => x.id === it.id)
					const next = hit ? cur.filter((x) => x.id !== it.id) : cur.concat([it])
					flash(hit ? ('已移出垫图：' + it.id) : ('已加入垫图：' + it.id + ' ' + (it.name || '')))
					return next
				})
			}
			// 打开挑选器时清掉上次的搜索与分类：换一个库还留着上次的筛选条件，会让人以为库是空的
			const openPicker = (k) => { setPicker(k); setPickQ(''); setPickGroup('') }
			const closePicker = () => { setPicker(null); setPickQ(''); setPickGroup('') }
			const toggleMood = (m) => setMoods((cur) =>
				cur.includes(m) ? cur.filter((x) => x !== m) : cur.concat([m]))
			// 自定义情绪：**技能允许用户明确指定**（「除非用户在需求中明确指定了情绪词」），
			// 被禁的是 AI 自作主张生造非标复合长句（技能原文点了名：
			// 「压抑、肃杀、孤注一掷的狂暴史诗感与生存觉醒」）。
			// 所以这里放开输入，但保留 15 个预设作为默认口径。
			const addMood = () => {
				const v = moodInput.trim().replace(/[，,、\s]+$/, '')
				if (!v) return
				if (moods.includes(v)) { setMoodInput(''); return }
				setMoods((cur) => cur.concat([v]))
				setMoodInput('')
			}
			// 智能随机抽卡：全库随机，不做「主题→风格」的静态映射（技能规范严禁那种死映射）
			const randomPick = () => {
				const pickOne = (arr) => (arr && arr.length ? arr[Math.floor(Math.random() * arr.length)] : null)
				const st = pickOne(catalog && catalog.styles)
				const la = pickOne(catalog && catalog.layouts)
				const co = pickOne(catalog && catalog.colors)
				setSel({ style: st, layout: Math.random() < 0.35 ? la : null, color: Math.random() < 0.5 ? co : null })
				// 融合模式下，场景风格也一起抽 —— 而且**刻意抽一个不同的**：
				// 同一种风格做角色和场景没有融合可言，技能明确要求两套视觉语言可辨
				let sc = ''
				if (fusionOn) {
					const pool = (catalog.styles || []).filter((x) => !st || x.id !== st.id)
					const s2 = pickOne(pool)
					if (s2) { sc = s2.id; setSceneStyle(s2.id) }
				}
				flash('已随机抽卡：' + (st ? st.id : '') + (la ? ' + ' + la.id : '') +
					(co ? ' + ' + co.id : '') + (sc ? ' + 场景 ' + sc : ''))
			}
			const clearAll = () => {
				setSel({ style: null, color: null, layout: null })
				setAssetRefs([])
				setMoods([])
				setRatio('')
				setWhitespace('')
				setSceneStyle('')
				flash('已清空选择')
			}

			const makeNewAsset = (catKey) => {
				// 原地开抽屉，**不跳去漫图创作** —— 这里只做"出一张基准图"这一件事，
				// 切页会把「填→生成→存」这条短链路拉成两段。
				// 角色有专属图型 IP-002（三视图基准图），道具/场景没有 —— 由生成逻辑按库自动带上。
				openLibGen(catKey)
			}

			const pending = jobs.filter((j) => j.status === 'queued' || j.status === 'running').length
			// 漫画流跑批时也要快轮询 —— 否则分镜板要等 60 秒才更新一次
			const seriesRunning = !!(series && (series.status === 'running' || series.status === 'queued'))
			const busyPoll = pending > 0 || seriesRunning
			React.useEffect(() => {
				// 有任务在跑就快轮询；空闲时慢一点——每次轮询要起几个 Python 进程，别空转
				const ms = busyPoll ? 4000 : 60000
				const t = window.setInterval(() => {
					reload()
					if (busyPoll) reloadSeries()
				}, ms)
				return () => window.clearInterval(t)
			}, [busyPoll, reload, reloadSeries])

			// 放大预览：点任意出图都能看大图（分镜板里的小图也要能放大，否则细节没法看）
			const openLightbox = (src, title, sub) => { setLightbox({ src, title, sub }) }
			const closeLightbox = () => setLightbox(null)
			React.useEffect(() => {
				if (!lightbox) return undefined
				const onKey = (e) => { if (e.key === 'Escape') closeLightbox() }
				window.addEventListener('keydown', onKey)
				return () => window.removeEventListener('keydown', onKey)
			}, [lightbox])

			const copy = async (text) => {
				if (!text) return
				try {
					await navigator.clipboard.writeText(text)
					flash('已复制')
				} catch (e) {
					flash('复制失败，请手动选择')
				}
			}

			// 出图请求体：preview 与 enqueue 共用同一份，避免两处参数漂移
			const genPayload = () => {
				const m = OUTPUT_MODES.find((x) => x.v === outMode) || OUTPUT_MODES[0]
				return {
					theme,
					styleId: sel.style && sel.style.id,
					colorId: sel.color && sel.color.id,
					layoutId: (sel.layout && sel.layout.id) || '',
					mode: m.skill,                    // 技能只认 pure-image / graphic-text
					outMode: outMode,                 // 出图模式（六选一）：资产库要按它筛选，必须存下来
					constraint: [
						m.extra,
						// 拍摄类型并进「构图要求」：它和出图模式带出的场景约束是同一层的东西。
						// 不新开字段 —— 多一个参数就要同步改 CLI、路由、DB 三处，不值。
						(outMode === 'photography' && photoType) ? ('拍摄类型：' + photoType) : '',
						// 画面文字语言也走这里：它同样是"场景层约束"，不是技能参数
						(TEXT_LANGS.find((x) => x.v === textLang) || {}).extra || ''
					].filter(Boolean).join('；'),
					fusionOn,
					sceneStyle: fusionOn ? sceneStyle : '',
					textLayout: (TEXT_LAYOUTS.find((x) => x.v === textLayout) || {}).extra || '',
					ratio,
					whitespace,
					mood: moods.join('、'),
					assetImgs: assetRefs.map((r) => r.img).filter(Boolean)
						.concat(uploads.map((u) => u.relPath)),
					// 融合模式下 withRef 仍给 true —— 它的实际语义是「用**实发版**提示词」
					// （sendZh，带资产一致性块），因为融合本来就没有编号参考图可垫。
					// 执行端若把 withRef 理解成「必须解析到参考图」，融合任务会自己把自己拦死。
					withRef,
					// 选了文章才带 draftId。只有「文章封面」模式才让服务端回写 ——
					// 配图是一组图，回写到正文靠 finalize.py 的占位符替换，不是这里的事。
					draftId: pickDraft ? String(pickDraft) : '',
					coverWriteBack: !!(pickDraft && outMode === 'article-cover')
				}
			}
			// 切模式时把该模式对应的画幅/留白带进来（之后用户仍可改）
			const applyOutMode = (v) => {
				const m = OUTPUT_MODES.find((x) => x.v === v)
				if (!m) return
				setOutMode(v)
				setRatio(m.ratio)
				setWhitespace(m.ws)
				flash(m.ratio
					? ('已切到「' + m.label + '」，画幅预设 ' + m.ratio + '（可改）')
					: ('已切到「' + m.label + '」'))
			}

			const doPreview = async (layoutOverride) => {
				// 必填先自己查一遍。**不要**把一个「参数没填」变成一条后端报错：
				// 后端只会说「the following arguments are required: --theme」，
				// 而用户需要知道的是「画面主题没填」——而且这种错误以前还会退化成一条命令行（见 execPython 的注释）。
				if (!styleReady) { flash('先选一个风格编号'); goTab('风格库'); return }
				if (fusionOn && !sceneStyle.trim()) { flash('风格融合要先选（或写）「场景风格」'); return }
				if (createMode === 'comic' ? !sourceText.trim() : !theme.trim()) {
					flash(createMode === 'comic' ? '先贴漫画文案再预览' : '先填画面主题再预览')
					return
				}
				try {
					// layoutOverride：从图型库的抽屉里点「按当前组合预览」时，
					// 用抽屉里那个图型，而不是生成页已选的
					const body = genPayload()
					if (layoutOverride !== undefined) body.layoutId = (layoutOverride && layoutOverride.id) || ''
					const d = await apiPost('/api/workbench/image-jobs', Object.assign({ action: 'preview' }, body))
					if (!d.ok) throw new Error(d.error || '组词失败')
					setDecision(d.decision || null)
					setPromptModal(Object.assign({ ok: true }, d))
				} catch (e) {
					// 失败也走弹窗：底部 toast 放不下长文本，而组词失败的原因往往正是长文本
					setPromptModal({ ok: false, error: String((e && e.message) || e) })
				}
			}

			// 打开图型详情时按需拉它的完整原文（161 个图型共 165 KB，不塞进首屏索引）
			const openDrawer = (it) => {
				setDrawer(it)
				setLayoutDoc(null)
				if (it && it.kind === 'layout') {
					apiGet('/api/workbench/image-catalog?layout=' + encodeURIComponent(it.id))
						.then((d) => setLayoutDoc(d && d.ok ? d : { ok: false, error: (d && d.error) || '读不到图型原文' }))
						.catch((e) => setLayoutDoc({ ok: false, error: String((e && e.message) || e) }))
				}
			}

			/**
			 * 电商详情页多图：**一次出一整组**。
			 * 详情页本来就是多图的（主图/场景/卖点/细节/参数…），一张张做效率太低。
			 * 拆解配方 = 技能自带的 EC 图型序列（见 EC_RECIPE），每个分镜带**自己的图型**。
			 */
			const doEcPreview = () => {
				const shots = ecShots(ecCount)
				setSeriesPreview({
					panels: shots.map((s, i) => '第 ' + (i + 1) + ' 张　' + s.layoutId + ' ' + s.label + ' —— ' + s.intent),
					meta: { produced: shots.length, source: 'recipe', auto: false }
				})
			}
			const doEcBatch = async () => {
				if (!styleReady) { flash('先选一个风格'); goTab('风格库'); return }
				if (!theme.trim()) { flash('先填商品信息'); return }
				setBusy(true)
				try {
					const info = theme.trim().replace(/[。.\s]+$/, '')
					// 挂了人物参考图时，**逐张说明这张要不要人** —— 否则模型会把所有参考图
					// 都当产品参考，于是一组详情图里一个人都不出现（实测踩过）。
					const hasPerson = assetRefs.some((r) => String(r.id || '').startsWith('CH-'))
					const panels = ecShots(ecCount).map((s) => ({
						layoutId: s.layoutId,
						// 商品信息 + 本张要做什么：图型原文提供版式，这句提供"这一张的重点"
						text: info + '｜本张分镜：' + s.label + '（' + s.intent + '）'
							+ (hasPerson
								? (s.person
									? '｜本张**需要出现人物**：必须是所附人物参考图里的同一个人（同一张脸、同一发型、同一套服装），不要另造模特'
									: '｜本张**不需要出现人物**，只有商品本身')
								: '')
					}))
					const body = Object.assign({
						action: 'create', title: '电商详情页 · ' + info.slice(0, 24),
						sourceText: theme.trim(), panels
					}, genPayload())
					body.layoutId = ''          // 每张图型都不同，系列上不能挂一个统一的
					const created = await apiPost('/api/workbench/image-series', body)
					if (!created.ok) throw new Error(created.error || '创建失败')
					const run = await apiPost('/api/workbench/image-series',
						{ action: 'run', seriesId: created.seriesId })
					if (!run.ok) throw new Error(run.error || '启动失败')
					flash('已开始生成 ' + created.panelCount + ' 张详情页图（' +
						created.panelCount + ' 张按张计费；多图并发出图，进度会跳着完成）')
					await reloadSeries()
					await reload()
				} catch (e) {
					flash(String((e && e.message) || e))
				} finally { setBusy(false) }
			}
			// 漫画流 / 电商详情页多图 / 文章插图共用右侧的「分镜板」
			const batchMode = createMode === 'comic'
				|| (outMode === 'ecommerce' && ecMulti)
				|| outMode === 'article-illustration'

			// 主题框此刻编辑的是哪个字段：sourceText（一串分镜/文案）还是 theme（单张画面的主题）。
			//
			// 判断依据不是 createMode，而是**这个模式在提交时读哪个字段**：
			//   · 漫画流、文章插图 → 走 doComic 多图链路，读 sourceText
			//   · 其余（纯图/图文/海报/封面/摄影/电商单图）→ 读 theme
			// 之前只判 `createMode === 'comic'`，于是「文章插图」的拆解结果
			// 写进了 sourceText，而输入框还绑着 theme —— 框里永远是空的（实测反馈）。
			// 凡是「拆完要回填」的功能，都必须认这一个判据，不能再各自写条件。
			const usesTextbox = createMode === 'comic' || outMode === 'article-illustration'

			const doGenerate = async () => {
				if (!styleReady) { flash('先选一个风格编号'); goTab('风格库'); return }
				if (fusionOn && !sceneStyle.trim()) { flash('风格融合要先选（或写）「场景风格」'); return }
				// 电商图：商品图是必需的。
				// 这个模式存在的意义就是「照着你的商品出图」；没有商品图它会退化成普通的纯图模式，
				// 那用户选它就没有意义了。自建资产里的道具/场景也算 —— 可复用的商品就该从库里来。
				if (outMode === 'ecommerce' && !uploads.length && !assetRefs.length) {
					flash('电商图模式需要商品图：上传一张，或从自建资产里选一个道具（想凭空画商品请用「纯图」）')
					return
				}
				// 漫画流：一段文案拆成 N 个分镜，各出一张
				if (createMode === 'comic') { await doComic(); return }
				// **文章插图：一组多图** —— 选一篇文章拆 N 个分镜，每个分镜出一张。
				// 原来它落到下面的单图分支，而配图拆解把分镜写进了 sourceText，
				// 单图分支读的是 theme → 「sourceText required」/「先填画面主题」来回报错。
				// 配图的语义本来就是「给这篇文章配一组图」，不该是一次一口气。
				if (outMode === 'article-illustration') { await doComic(); return }
				// 电商详情页多图：一次出一整组（每张图型不同）
				if (outMode === 'ecommerce' && ecMulti) { await doEcBatch(); return }
				if (!theme.trim()) { flash('先填画面主题'); return }
				// 分步精修：先给出完整提示词让人确认，不直接花掉一次出图
				if (createMode === 'stepwise') { await doPreview(); return }
				setBusy(true)
				try {
					const enq = await apiPost('/api/workbench/image-jobs',
						Object.assign({ action: 'enqueue', arms, size: size || undefined }, genPayload()))
					if (!enq.ok) throw new Error(enq.error || '入队失败')
					const run = await apiPost('/api/workbench/image-run', { jobId: enq.job.id })
					if (!run.ok) throw new Error(run.error || '启动失败')
					setPreviewJobId(enq.job.id)      // 预览区改成显示**这一次**的产出
					flash('已开始生成（约 30–70 秒）')
					await reload()
				} catch (e) {
					flash(String((e && e.message) || e))
				} finally {
					setBusy(false)
				}
			}

			const rerun = async (job) => {
				setBusy(true)
				try {
					// 漫画流的分镜任务：**重跑它自己**。
					// 不能走下面的「新建独立任务」——分镜卡读的是系列里那条记录，
					// 新建的任务跟那张卡没有任何关系，现象就是「队列里在生成、
					// 卡片还写着失败」（实测 #93：series_id=None，跟 #12 那组无关）。
					// image-take 不检查原状态，所以失败的任务可以直接再跑。
					if (job.series_id) {
						const run = await apiPost('/api/workbench/image-run', { jobId: job.id })
						if (!run.ok) throw new Error(run.error || '启动失败')
						setPreviewJobId(job.id)
						flash('已重跑第 ' + (job.panel_index || '?') + ' 镜（#' + job.id + '）')
						await reload()
						// 分镜板的状态来自系列查询，不一并刷新的话卡片还是「失败」
						await reloadSeries()
						return
					}
					let p = {}
					try { p = JSON.parse(job.params_json || '{}') } catch (e) { p = {} }
					// 把原来的垫图带过去。任务里存的是**绝对路径**，而 assetImgs
					// 本来就支持绝对路径（node 半 isAbsolute 分支会原样用，并做越界与存在性检查）。
					// 这里以前发的是空数组，配着一条说「直接走 assetRefPaths」的注释 ——
					// 而 enqueue 路由根本没有 assetRefPaths 这个字段，于是重跑一律丢垫图，
					// 人物长相跟着变。注释和代码说的不是一回事，以代码为准修掉。
					let refs = []
					try { refs = JSON.parse(job.asset_ref_path || '[]').filter(Boolean) } catch (e) { refs = [] }
					const enq = await apiPost('/api/workbench/image-jobs', {
						action: 'enqueue', theme: job.theme, styleId: job.style_id,
						colorId: job.color_id, layoutId: job.layout_id,
						withRef: !!job.with_ref, arms: job.arms, size: job.size,
						mode: p.mode, ratio: p.ratio, whitespace: p.whitespace,
						mood: p.mood, textReq: p.textReq, redraw: p.redraw,
						// 其余场景层参数一并转发。以前只转 6 个，
						// subject / constraint / textLayout / outMode 全丢 ——
						// 而**人物锚点就存在 constraint 里**，丢了它重跑的图长相必然变。
						subject: p.subject, constraint: p.constraint,
						textLayout: p.textLayout, outMode: p.outMode,
						assetImgs: refs
					})
					if (!enq.ok) throw new Error(enq.error || '入队失败')
					const run = await apiPost('/api/workbench/image-run', { jobId: enq.job.id })
					if (!run.ok) throw new Error(run.error || '启动失败')
					setPreviewJobId(enq.job.id)
					flash('已重跑 #' + enq.job.id)
					await reload()
				} catch (e) { flash(String((e && e.message) || e)) } finally { setBusy(false) }
			}

			if (catError) {
				return h('div', { style: S.page },
					h('div', { style: IS.flexCol },
						h('div', { style: S.head }, h('h1', { style: S.h1 }, '生图工作台')),
						h('div', { style: S.body },
							h('div', { style: S.err }, '读不到风格库：' + catError +
								'\n技能应装在 <DSH_HOME>/skills/handraw-style，可用 DSH_WORKBENCH_SKILL_ROOT 覆盖。'))))
			}
			if (!catalog) {
				return h('div', { style: S.page }, h('div', { style: S.empty }, '正在读取风格库…'))
			}

			// ── 四个画廊：各自是独立模块 ──
			//    四种不同的资产，共用同一套浏览/筛选/详情交互，但各自是独立入口。
			//    合并成一个带子切换的页会让人以为只做了第一个——第一版就是这么被误会的。
			const GALLERIES = [
				{ mod: '风格库', kind: 'style', key: 'styles', unit: '种手绘风格',
				  note: '技能契约里的 001–324 是全局序号，卡片上的 ID 是组内编号（如 257 → FE-059）。纯数字按编号精确搜。' },
				{ mod: '图型库', kind: 'layout', key: 'layouts', unit: '种排版图型',
				  note: '**图型是排版模板**：每种给一套构图与版式，选中后其原文会逐字拼进提示词，出图就按这个排版来。不是创作案例展示。' },
				{ mod: '主色调', kind: 'color', key: 'colors', unit: '种经典单色',
				  note: '选中后写进提示词的「主题色」段；每个色自带中英文名与一句调性说明。' }
			]
			// 角色 / 道具 / 场景不走画廊：它们不是只读预置库，而是可增可改的**资产库**
			// （出图时作为垫图引用，保证跨媒介形象不漂移），所以单独一个模块。
			const ASSET_MOD = '角色资产库'
			const ASSET_CATS = ['characters', 'props', 'scenes']
			const GAL_BY_MOD = {}
			GALLERIES.forEach((g) => { GAL_BY_MOD[g.mod] = g })
			const curGal = GAL_BY_MOD[mod] || null

			// 图型分组在数据里是英文 slug，翻成中文；风格分组取「/」前的中文段
			const GROUP_ZH = {
				'social-card': '社媒卡', infographic: '信息图', 'comic-storyboard': '漫画分镜',
				'ip-character': 'IP 角色', ecommerce: '电商图'
			}
			const groupLabel = (it) => (it.kind === 'layout'
				? (GROUP_ZH[it.groupKey] || it.groupKey)
				: String(it.group || it.groupKey || '').split(' / ')[0])

			const pick = (it, slot) => {
				setSel((cur) => {
					const next = Object.assign({}, cur)
					next[slot] = (cur[slot] && cur[slot].id === it.id) ? null : it
					return next
				})
				if (slot === 'style') flash('已选风格 ' + (it.legacy ? '#' + it.legacy + '（' + it.id + '）' : it.id))
				if (slot === 'color') flash('已选主题色 ' + it.id)
				if (slot === 'layout') flash('已选图型 ' + it.id)
			}
			const slotOf = (it) => (it.kind === 'layout' ? 'layout' : it.kind === 'color' ? 'color' : 'style')
			const isPicked = (it) => {
				const s = sel[slotOf(it)]
				return !!(s && s.id === it.id)
			}
			const imgUrl = (it, from) => '/api/workbench/image-asset?p=' +
				encodeURIComponent(it.img) + '&from=' + (from || 'skill')

			// ── 画廊（风格 / 图型 / 主题色 / 角色 四个子库） ──
			// ── 画廊 / 挑选器共用的筛选 ──
			// **判定逻辑只写一份**：画廊页与挑选抽屉共用，避免两套语义漂移。
			// 尤其是「纯数字按编号精确搜」这条 —— 写两遍迟早有一遍忘改。
			const groupOptions = (all) => {
				const out = []
				all.forEach((it) => {
					if (!out.some((x) => x.k === it.groupKey)) {
						out.push({ k: it.groupKey, label: groupLabel(it) })
					}
				})
				return out
			}
			// 搜索语义分两种，别混：
			//   · 纯数字（可带 #）= 按编号**精确**搜，且**只认 legacy**。
			//     018 是全局唯一的 #018（FA-018），但 -018 在 8 个组里各有一个，
			//     拿组内序号兜底会一次返回 7 条（实测）。想按组内编号找就写完整 ID。
			//   · 其它 = 模糊搜（ID / 编号 / 名称 / 作者 / 关键词）。
			const filterItems = (all, kind, qq, grp) => {
				const kw = String(qq || '').trim().replace(/^[#＃]/, '').toLowerCase()
				const isNumQuery = /^\d{1,3}$/.test(kw)
				return all.filter((it) => {
					if (grp && it.groupKey !== grp) return false
					if (!kw) return true
					if (isNumQuery && kind === 'style') return it.legacy === kw.padStart(3, '0')
					const hay = [it.id, it.legacy, it.name, it.nameEn, it.author, it.traits,
						(it.keywords || []).join(' ')].filter(Boolean).join(' ').toLowerCase()
					return hay.replace(/[\s-]/g, '').includes(kw.replace(/[\s-]/g, ''))
				})
			}

			// 一个画廊模块的视图。三个 tab 共用这套浏览/筛选/详情，只有数据与文案不同。
			const galleryView = (g) => {
				const all = catalog[g.key] || []
				const groups = groupOptions(all)
				const visible = filterItems(all, g.kind, q, group)
				const kwHit = String(q || '').trim().replace(/^[#＃]/, '').toLowerCase()
				const numHit = (/^\d{1,3}$/.test(kwHit) && g.kind === 'style' && visible.length === 1)
					? visible[0].legacy + ' → ' + visible[0].id : ''
				return h('div', { style: IS.flexCol },
					h('div', { style: S.head },
						h('h1', { style: S.h1 }, g.mod),
						h('p', { style: S.sub }, all.length + ' ' + g.unit + '。' + g.note),
						h('input', {
							style: S.search,
							placeholder: g.kind === 'style'
								? '按编号搜（如 257 / #18 / FA-018），或搜名称、作者、关键词…'
								: '搜索名称 / 编号 / 关键词…',
							value: q, onChange: (e) => setQ(e.target.value)
						}),
						numHit ? h('p', { style: Object.assign({}, IS.meta, { marginTop: '6px' }) },
							'编号 ' + numHit + '（001–324 是全局序号，卡片上的 ID 是组内编号）') : null,
						h('div', { style: IS.subTabs },
							h('span', { style: Object.assign({}, IS.meta, { alignSelf: 'center', marginRight: '2px' }) }, '查看：'),
							h('button', {
								type: 'button', style: Object.assign({}, IS.pill, group === '' ? IS.pillOn : null),
								onClick: () => setGroup('')
							}, '全部 ' + all.length),
							groups.map((x) => h('button', {
								key: x.k, type: 'button',
								style: Object.assign({}, IS.pill, group === x.k ? IS.pillOn : null),
								onClick: () => setGroup(x.k)
							}, x.label + ' ' + all.filter((it) => it.groupKey === x.k).length)))),
					h('div', { style: S.body },
						visible.length === 0
							? h('div', { style: S.empty }, '没有匹配的条目')
							: h('div', { style: IS.grid }, visible.map((it) => h('button', {
								key: it.id, type: 'button',
								style: Object.assign({}, IS.card, isPicked(it) ? IS.cardOn : null),
								onClick: () => openDrawer(it),
								onDoubleClick: () => pick(it, slotOf(it))
							},
								it.img
									? h('img', { style: IS.thumb, src: imgUrl(it), loading: 'lazy', alt: it.id })
									: h('div', { style: Object.assign({}, IS.thumb, { display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--dsw-alias-label-secondary)', fontSize: '11px' }) }, '无图'),
								h('div', { style: IS.name }, it.name || it.id),
								h('div', { style: IS.meta },
									it.legacy ? h('span', { style: IS.idBadge }, '#' + it.legacy + '　') : null,
									h('span', { style: IS.idBadge }, it.id),
									it.author ? ' · ' + it.author : ''),
								isPicked(it) ? h('span', { style: Object.assign({}, S.tag, { borderColor: 'currentColor' }) }, '已选') : null
							)))))
			}

			// ── 角色资产库（角色 / 道具 / 场景）──
			//    它不是只读画廊：这些基准图要在出图时当**垫图**用（保持主体一致），
			//    所以还要能往里加资产、并且能从生成物一键归档进来。
			const assetLibView = (() => {
				if (!assetLib) {
					return h('div', { style: IS.flexCol },
						h('div', { style: S.head }, h('h1', { style: S.h1 }, ASSET_MOD)),
						h('div', { style: S.body },
							assetErr
								? h('div', { style: S.err }, assetErr)
								: h('div', { style: S.empty }, '正在读取资产库…')))
				}
				const cats = assetLib.categories
				const cur = cats[assetCat] || cats.characters
				const lib = assetLib.library
				const catName = cur.label.replace('库', '')
				return h('div', { style: IS.flexCol },
					h('div', { style: S.head },
						h('h1', { style: S.h1 }, ASSET_MOD),
						h('p', { style: S.sub },
							'角色 / 道具 / 场景三类基准图。出图时作为垫图引用，保持主体形象一致、跨媒介不漂移。' +
							'库内所有资产都以纯参考图形式参与出图，所以不需要维护冗长的外观描述。'),
						// 图库目录的挂载入口**不放在这里**：它属于「生成模块统一设计」的一部分，
						// 这里只显示当前状态。（2026-10-07 按用户要求移出，未在生成模块里自造 UI。）
						lib.initialized
							? h('div', { style: Object.assign({}, IS.meta, { marginTop: '8px' }) },
								'图库目录：' + lib.dir)
							: null,
						h('div', { style: IS.subTabs },
							ASSET_CATS.map((k) => h('button', {
								key: k, type: 'button',
								style: Object.assign({}, S.tab, assetCat === k ? S.tabOn : S.tabOff),
								onClick: () => setAssetCat(k)
							}, cats[k].label + ' ' + cats[k].count)))),
					h('div', { style: S.body },
						assetErr ? h('div', { style: S.err }, assetErr) : null,
						h('div', { style: S.block },
							h('div', { style: S.blockTitle }, cur.label + '：怎么往里加资产'),
							cur.createHint
								? h('div', { style: Object.assign({}, IS.row, { marginBottom: '8px' }) },
									h('span', { style: IS.meta }, '① 出基准图（复制这句给 AI，或点右侧按钮）：'),
									h('code', { style: IS.code }, cur.createHint),
									h('button', { type: 'button', style: S.mini, onClick: () => copy(cur.createHint) }, '复制'))
								: null,
							h('div', { style: IS.row },
								h('span', { style: IS.meta }, (cur.createHint ? '② ' : '') + '归档到本库：'),
								h('code', { style: IS.code }, cur.saveHint),
								h('button', { type: 'button', style: S.mini, onClick: () => copy(cur.saveHint) }, '复制')),
							h('div', { style: Object.assign({}, IS.row, { marginTop: '10px' }) },
								h('button', { type: 'button', style: IS.primary, onClick: () => makeNewAsset(assetCat) },
									'生成新' + catName),
								h('span', { style: IS.meta },
									cur.presetLayout
										? ('会带入本库的预设图型 ' + cur.presetLayout + ' 并跳到生成页')
										: '本库没有预设图型，到生成页自己挑'))),
						cur.count === 0
							? h('div', { style: S.empty }, cur.label + '还是空的 —— 按上面两步加一个，或直接「生成新' + catName + '」。')
							: h('div', { style: IS.grid }, cur.items.map((it) => h('div', { key: it.id, style: IS.card },
								it.img
									? h('img', {
										style: Object.assign({}, IS.thumb, { cursor: 'zoom-in' }),
										src: imgUrl(it), loading: 'lazy', alt: it.id,
										// 卡片上的图直接点开看大图 —— 「查看大图」那个按钮要多走一步抽屉
										onClick: () => openLightbox(imgUrl(it), it.id + '　' + (it.name || ''),
											(it.tags || []).join(' · ') || '点击任意处关闭')
									})
									: h('div', { style: Object.assign({}, IS.thumb, { display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--dsw-alias-label-secondary)', fontSize: '11px' }) }, '无图'),
								h('div', { style: IS.name }, it.name || it.id),
								h('div', { style: IS.meta },
									h('span', { style: IS.idBadge }, it.id),
									it.isCustom ? ' · 自建' : ' · 官方预置',
									it.createdAt ? ' · ' + it.createdAt : ''),
								(it.tags || []).length
									? h('div', { style: IS.row },
										it.tags.map((t, i) => h('span', { key: 'tag' + i, style: S.tag }, t)))
									: null,
								h('div', { style: IS.row },
									// 有描述才给「详情」：官方预置资产没写描述，点了会是空弹层
									(it.desc || it.role || (it.facts || []).length)
										? h('button', {
											type: 'button', style: S.mini,
											onClick: () => setAssetDetail(it)
										}, '详情')
										: null,
									h('button', {
										type: 'button', style: S.mini,
										onClick: () => setDrawer(Object.assign({}, it, { kind: 'asset' }))
									}, '查看大图'),
									// 下载成 PNG（资产存的是 webp，前端 canvas 转码导出）
									h('button', {
										type: 'button', style: S.mini,
										onClick: () => downloadPng(it)
									}, '下载 PNG'),
									h('button', { type: 'button', style: S.mini, onClick: () => useAsset(it) }, '以此出图'),
									// 官方预置资产不给删（它们是技能自带的，删了下次更新又会回来；
									// 而且 delete_asset 只管自建库）——所以只对自建资产显示
									it.isCustom
										? h('button', {
											type: 'button', style: Object.assign({}, S.mini, { color: '#b42318' }),
											onClick: () => doRemoveLibAsset(it, assetCat)
										}, '删除')
										: null),
								(assetRefs.some((x) => x.id === it.id))
									? h('span', { style: Object.assign({}, S.tag, { borderColor: 'currentColor' }) }, '已作垫图')
									: null))))
				)
			})()

			// ── 生成：左表单 + 右渲染预览 ──
			//    布局与交互对齐参考产品：左侧一列分组卡片、底部固定主行动按钮、右侧渲染预览。
			//    分组内容按「技能提示词真正需要什么信息」来排（出图模式与留白 / 主题 /
			//    画幅与情绪 / 视觉资产与风格搭配），而不是照抄参考产品的字段。
			const RATIO_PRESETS = [
				{ label: '小红书/公众号贴图', v: '3:4' },
				{ label: '公众号封面', v: '2.35:1' },
				{ label: 'X 文章封面', v: '5:2' },
				{ label: '文章插图', v: '4:3' },
				{ label: '方块', v: '1:1' },
				{ label: '手机全屏', v: '9:16' }
			]
			const MOODS = ['治愈', '童趣', '松弛', '幽默', '诗意', '浪漫', '活力', '微丧',
				'孤寂', '紧张', '庄严', '荒诞', '恐怖', '神秘', '激烈']
			const WHITESPACES = ['正常', '适中', '多']
			// 自定义情绪（不在 15 个预设里的）要单独渲染，否则选中后看不见
			const customMoods = moods.filter((m) => MOODS.indexOf(m) < 0)
			const OUTPUT_MODES = [
				{ v: 'pure-image', label: '纯图', skill: 'pure-image', ratio: '', ws: '', extra: '' },
				{ v: 'graphic-text', label: '图文', skill: 'graphic-text', ratio: '', ws: '', extra: '' },
				{ v: 'poster', label: '海报', skill: 'graphic-text', ratio: '2:3', ws: '多',
				  extra: '海报构图：大标题与主视觉并重，信息层级清晰' },
				{ v: 'article-illustration', label: '文章插图', skill: 'pure-image', ratio: '4:3', ws: '', extra: '' },
				{ v: 'article-cover', label: '文章封面', skill: 'graphic-text', ratio: '2.35:1', ws: '',
				  extra: '封面构图：标题与主视觉协调，缩略图尺寸下仍能辨识' },
				{ v: 'photography', label: '摄影', skill: 'pure-image', ratio: '3:2', ws: '',
				  extra: '写实摄影质感：真实光影与材质，不要手绘笔触' },
				// 电商图**不是海报的子类**：海报技能的字段是「投放场景/受众/情感基调」（广告海报），
				// 技能里完全没有「商品/产品/主图」；而电商在图型层是独立一类（EC-001~EC-024 共 24 个）。
				// 所以这里单立一项：技能走纯图（EC 图型本来就不加图文后缀），默认 1:1 主图比例，
				// 并开放「商品图上传」作为主体参考。
				{ v: 'ecommerce', label: '电商图', skill: 'pure-image', ratio: '1:1', ws: '',
				  extra: '电商商品图：主体商品清晰突出、背景干净，第一眼看清商品' }
			]
			// 必填标记。**只标真正会拦住提交的字段** ——
			// 标了星号却不拦、或者拦了却不标星，两种都会让人不再信这个标记。
			const Req = () => h('span', {
				style: { color: '#d92d20', fontWeight: 700, marginRight: '3px' }, title: '必填'
			}, '*')
			const seg = (opts, cur, onPick) => h('div', { style: IS.seg },
				opts.map((o) => h('button', {
					key: String(o.v), type: 'button',
					style: Object.assign({}, IS.segBtn, cur === o.v ? IS.segOn : null),
					onClick: () => onPick(o.v)
				}, o.label)))
			const chipBtn = (label, on, onClick) => h('button', {
				key: label, type: 'button',
				style: Object.assign({}, IS.chip, on ? IS.chipOn : null), onClick
			}, label)
			const sec = (no, title, extra, kids) => h('div', { style: IS.sec },
				h('div', { style: IS.secHead }, h('span', { style: IS.secNo }, no),
					h('span', { style: { fontWeight: 650, fontSize: '13px' } }, title), extra || null),
				kids)
			const pickCard = (label, it, slotKey, hint, required) => h('button', {
				type: 'button', style: IS.pickCard, onClick: () => openPicker(slotKey)
			},
				it && it.img
					? h('img', { style: IS.pickThumb, src: imgUrl(it), loading: 'lazy', alt: it.id })
					: h('div', { style: Object.assign({}, IS.pickThumb, { display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--dsw-alias-label-secondary)', fontSize: '11px' }) }, hint),
				h('div', { style: IS.label }, required ? Req() : null, label + (it ? '' : '（未选）')),
				it ? h('div', { style: IS.name }, (it.legacy ? '#' + it.legacy + ' ' : '') + it.id) : null,
				it ? h('div', { style: IS.meta }, it.name || '') : h('div', { style: IS.meta }, '点击选择'))
			const dec = decision || {}
			// 预览区显示的是**这一次创作出来的那张**，而不是"全库最新的那张"。
			//
			// 之前写的是 assets[0]（最新生成物），结果：打开页面时左侧主题还是空的，
			// 右侧却摆着一张完整的成品图 —— 任何人都会以为"这是我当前设置生成的"。
			// 预览区回答的是"我这次做出来的东西长什么样"，不是"我最近做过什么"。
			// （历史回看是「我的创作」的职责，两处不该混。）
			const latest = previewJobId
				? assets.find((a) => a.job_id === previewJobId)
				: null
			// 预览区在**等出图**时也要有反馈 —— 否则它和"什么都没发生"长得一模一样：
			// 点了生成，左侧队列显示「生成中」，右侧还是一句"准备开始生成"，用户会以为没提交成功。
			const previewJob = previewJobId
				? jobs.find((j) => j.id === previewJobId)
				: null
			const previewRunning = !!(previewJob
				&& (previewJob.status === 'queued' || previewJob.status === 'running'))
			// 耗时直接用任务行的 created_at 算，不额外存 state（少一个可能不同步的来源）
			const previewStartedMs = (previewJob && previewJob.created_at)
				? new Date(String(previewJob.created_at).replace(' ', 'T')).getTime()
				: 0
			const previewElapsed = previewStartedMs
				? Math.max(0, Math.round((Date.now() - previewStartedMs) / 1000))
				: 0

			// ── 分镜板（漫画流右栏）──
			//   每镜一格：跑完就换成图，没跑完显示状态。图与分镜靠 job_id 对上。
			const comicPanels = (series && series.panels) || []
			const comicDone = (series && series.doneCount) || 0
			const panelAsset = {}
			;((series && series.assets) || []).forEach((a) => { panelAsset[a.job_id] = a })
			const comicBoard = h('div', { style: IS.previewBox },
				comicPanels.length === 0
					? h('div', { style: Object.assign({}, S.empty, { padding: '30px 0' }) },
						'还没有分镜。左侧选「漫画流」、贴一段文案，点「预览拆解」看看会被切成几镜。')
					: h('div', null,
						h('div', { style: IS.rowWrap },
							h('span', { style: Object.assign({}, S.tag, { borderColor: 'currentColor' }) },
								'漫画流 #' + (series && series.id)),
							h('span', { style: IS.meta }, '风格 ' + ((series && series.style_id) || '—')),
							h('span', { style: IS.meta }, comicDone + ' / ' + comicPanels.length + ' 完成'),
							(series && series.error)
								? h('span', { style: { fontSize: '11px', color: '#b42318' } }, series.error)
								: null),
						h('div', {
							style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: '10px', marginTop: '10px' }
						}, comicPanels.map((p) => {
							const a = panelAsset[p.id]
							return h('div', {
								key: p.id,
								style: { border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', borderRadius: '10px', padding: '7px', background: 'var(--dsw-alias-bg-layer-1)' }
							},
								a
									? h('img', {
										style: { width: '100%', borderRadius: '7px', display: 'block', cursor: 'zoom-in' },
										src: '/api/workbench/image-asset?p=' + encodeURIComponent(a.rel_path) + '&from=workspace',
										alt: 'panel-' + p.panel_index, loading: 'lazy',
										onClick: () => openLightbox(
											'/api/workbench/image-asset?p=' + encodeURIComponent(a.rel_path) + '&from=workspace',
											'漫画流 #' + (series && series.id) + ' · 第 ' + p.panel_index + ' 镜',
											'点击看大图')
									})
									: h('div', {
										style: {
											width: '100%', aspectRatio: '1 / 1', borderRadius: '7px',
											background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 6%, transparent)',
											display: 'flex', alignItems: 'center', justifyContent: 'center',
											fontSize: '11.5px', color: IS_STATUS_COLOR[p.status] || 'var(--dsw-alias-label-secondary)'
										}
									}, IS_STATUS_ZH[p.status] || p.status),
								h('div', { style: Object.assign({}, IS.meta, { marginTop: '6px', fontWeight: 600 }) },
									'第 ' + p.panel_index + ' 镜'),
								h('div', {
									style: {
										fontSize: '11px', lineHeight: '1.45', color: 'var(--dsw-alias-label-secondary)',
										display: '-webkit-box', WebkitLineClamp: 4, WebkitBoxOrient: 'vertical', overflow: 'hidden'
									}
								}, p.theme || ''))
						}))))
			// 图型会自动切图文模式（技能规范），显示要跟着走；出图模式本身是场景层，不改
			const modeDef = OUTPUT_MODES.find((x) => x.v === outMode) || OUTPUT_MODES[0]
			const effMode = sel.layout ? 'graphic-text' : modeDef.skill
			// 把技能的判定说成人话：这三种来源对应三种不同的出图策略
			const decisionText = (d) => {
				const src = (d && d.activation_source) || ''
				if (src === 'name+style') return '强激活：只给风格名就够 —— 不给特征词，也不需要垫图'
				if (src === 'name+style+traits') return '名称不够强：会附带核心特征词 —— 不需要垫图'
				if (src.indexOf('reference-image') >= 0) return '名称与特征词都不够强 —— 技能建议垫参考图'
				return src ? ('判定来源：' + src) : ''
			}
			// 风格融合：「角色风格」必须是编号；「场景风格」可以是编号，也可以直接写名称（如 写实）
			const isStyleId = (v) => /^[A-Za-z]{2}-\d{3}$/.test(String(v || '').trim())
			const sceneStyleLabel = () => {
				if (!sceneStyle) return { title: '未选', sub: '' }
				if (!isStyleId(sceneStyle)) {
					return { title: sceneStyle, sub: '自定义名称 · 按原样写入，不展开' }
				}
				const it = (catalog.styles || []).find((x) => x.id === sceneStyle)
				return {
					title: it ? ((it.legacy ? '#' + it.legacy + ' ' : '') + (it.name || it.id)) : sceneStyle,
					sub: sceneStyle + ' · 按生图方式完整展开'
				}
			}
			// 画幅 → 接口尺寸的提示。换算表来自后端索引（catalog.ratioToSize），
			// **不在 JS 里再抄一份** —— 抄一份就必然与后端漂移。
			const ratioSizeHint = (r) => {
				const v = String(r || '').trim().toLowerCase().replace(/\s/g, '')
				if (!v) return ''
				if (/^\d{2,5}x\d{2,5}$/.test(v)) return '直接按 ' + v + ' 请求'
				const hit = (catalog && catalog.ratioToSize && catalog.ratioToSize[v]) || ''
				if (!hit) return '接口认不出这个比例，将用配置默认尺寸'
				const approx = (catalog.ratioApprox || []).indexOf(v) >= 0
				return '接口按 ' + hit + ' 出图' + (approx ? '（最接近档，非精确比例）' : '')
			}
			const studioView = h('div', { style: IS.studio },
				h('div', { style: IS.formCol },
					h('div', { style: IS.rowWrap },
						seg([{ v: 'one-shot', label: '⚡ 一键生图' }, { v: 'stepwise', label: '✦ 分步精修' },
							{ v: 'comic', label: '🎬 漫画流' }],
							createMode, setCreateMode),
						h('span', { style: IS.meta },
							createMode === 'comic'
								? '一段文案拆成多镜，每镜各出一张'
								: (createMode === 'one-shot' ? '跳过提示词确认，直接出图' : '先给出完整提示词，确认后再出图')),
						h('span', { style: Object.assign({}, IS.meta, { marginLeft: 'auto' }) },
							Req(), '标星为必填')),

					sec('1', '出图模式与留白', null, [
						h('div', { style: IS.rowWrap },
							h('span', { style: IS.label }, '出图模式'),
							h('div', { style: IS.seg },
								OUTPUT_MODES.map((m) => h('button', {
									key: m.v, type: 'button',
									style: Object.assign({}, IS.segBtn, outMode === m.v ? IS.segOn : null),
									onClick: () => applyOutMode(m.v)
								}, m.label))),
							h('span', { style: IS.meta },
								'技能模式：' + (modeDef.skill === 'graphic-text' ? '图文' : '纯图'))),
						h('p', { style: Object.assign({}, IS.meta, { margin: '7px 0 9px' }) },
							modeDef.ratio
								? ('「' + modeDef.label + '」对应画幅 ' + modeDef.ratio + '，已带入下方第 3 组（可改）' +
									(modeDef.ws ? '；留白预设「' + modeDef.ws + '」' : ''))
								: (sel.layout ? '已选图型 → 技能会自动走图文模式' : '该模式不预设画幅，在第 3 组自由选择')),
						h('div', { style: IS.rowWrap },
							h('span', { style: IS.label }, '留白'),
							WHITESPACES.map((w) => chipBtn(w, whitespace === w,
								() => setWhitespace(whitespace === w ? '' : w))),
							h('span', { style: IS.meta }, '技能无此参数，走「附加约束」通道')),
						// 文字排布：只在图文模式有意义（纯图模式下画面本就不出现文字）
						h('div', { style: Object.assign({}, IS.rowWrap, { marginTop: '8px' }) },
							h('span', { style: IS.label }, '文字排布'),
							TEXT_LAYOUTS.map((t) => chipBtn(t.label, textLayout === t.v, () => {
								setTextLayout(t.v)
								// 选了具体的文字排布，就等于要图文 —— 自动把模式切过去，省一步
								if (t.v && modeDef.skill === 'pure-image' && !sel.layout) setOutMode('graphic-text')
							})),
							h('span', { style: IS.meta },
								effMode === 'graphic-text'
									? '技能无此参数，走「附加约束」通道'
									: '当前是纯图模式，选任一项会自动切到图文')),
						// 画面文字语言：一组图里模型会随机制中英文，不锁就中英混排
						h('div', { style: Object.assign({}, IS.rowWrap, { marginTop: '8px' }) },
							h('span', { style: IS.label }, '画面文字语言'),
							TEXT_LANGS.map((t) => chipBtn(t.label, textLang === t.v, () => setTextLang(t.v))),
							h('span', { style: IS.meta },
								'技能无此参数，走「附加约束」通道 · 一组图必须锁同一种语言，否则会中英混排'))
					]),

					sec('2', [Req(), outMode === 'article-illustration' ? '插图画面（每段一镜）'
						: createMode === 'comic' ? '漫画文案（按空行分段）'
							: (outMode === 'ecommerce' ? '商品信息（越详细越准）' : '画面主题与内容')],
						h('span', { style: { marginLeft: 'auto', fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' } },
							(usesTextbox ? sourceText.length : theme.length) + ' / 3000'), [
						// 电商图：单张 or 详情页多图。详情页本来就是多图的，一张张做效率太低。
						outMode === 'ecommerce' && createMode !== 'comic'
							? h('div', { style: Object.assign({}, IS.rowWrap, { marginBottom: '9px' }) },
								h('span', { style: IS.label }, '出图数量'),
								seg([{ v: false, label: '单张主图' }, { v: true, label: '详情页多图' }],
									ecMulti, (v) => { setEcMulti(v); setSeriesPreview(null) }),
								ecMulti
									? h('div', { style: IS.seg },
										h('button', {
											type: 'button', style: IS.segBtn,
											onClick: () => setEcCount(Math.max(2, ecCount - 1))
										}, '−'),
										h('span', { style: { minWidth: '34px', textAlign: 'center', fontWeight: 650, fontSize: '12.5px' } },
											String(ecCount)),
										h('button', {
											type: 'button', style: IS.segBtn,
											onClick: () => setEcCount(Math.min(EC_RECIPE.length, ecCount + 1))
										}, '+'))
									: null,
								ecMulti
									? h('button', { type: 'button', style: S.mini, onClick: doEcPreview }, '预览拆解')
									: null,
								h('span', { style: IS.meta },
									ecMulti
										? '按技能自带的电商图型序列出 ' + ecCount + ' 张'
										: '只出一张（主图）'))
							: null,
						// 文章选择：只在「文章封面 / 文章插图」两种模式下出现。
						// 选了文章就能「一键拆解」—— 封面读全篇给一句画面描述；
						// 配图把整篇拆成 N 个分镜。拆完写进下面的框/分镜面板，**不出图**：
						// 拆解是给素材，出图是花钱，两件事不能合成一个按钮。
						(outMode === 'article-cover' || outMode === 'article-illustration')
							&& createMode !== 'comic'
							? h('div', { style: { marginBottom: '9px' } },
								h('div', { style: IS.rowWrap },
									h('span', { style: IS.label }, '关联文章'),
									// 用按钮开弹窗而不是 <select>：文章多了下拉要滚半天，
									// 而且看不到封面和赛道 —— 选完才发现选错，只能重来。
									h('button', {
										type: 'button',
										style: Object.assign({}, IS.select, {
											maxWidth: '460px', textAlign: 'left', cursor: 'pointer',
											display: 'inline-flex', alignItems: 'center', gap: '8px'
										}),
										onClick: () => { setDraftQ(''); setDraftPage(1); setDraftPicker(true) }
									},
										pickedDraftObj
											? (coverUrl(pickedDraftObj)
												? h('img', {
													src: coverUrl(pickedDraftObj), alt: '',
													style: {
														width: '42px', height: '24px', objectFit: 'cover',
														borderRadius: '4px', flex: '0 0 auto'
													}
												})
												: h('span', {
													style: {
														width: '42px', height: '24px', borderRadius: '4px',
														background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent)',
														flex: '0 0 auto'
													}
												}))
											: null,
										h('span', { style: { flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
											pickedDraftObj
												? ('#' + pickedDraftObj.id + ' ' + (pickedDraftObj.title || '(无标题)'))
												: '— 点这里选一篇文章 —'),
										h('span', { style: { opacity: 0.5, flex: '0 0 auto' } }, '▾')),
									pickDraft
										? h('button', {
											type: 'button', style: S.mini,
											onClick: () => { setPickDraft(''); setBriefFrom(''); setCoverOpts([]) }
										}, '✕ 取消关联')
										: null,
									h('button', {
										type: 'button', style: S.mini, disabled: briefBusy || !pickDraft,
										onClick: () => doArticleBrief(outMode === 'article-illustration')
									}, briefBusy ? '拆解中…'
										: (outMode === 'article-illustration' ? '✨ 一键拆分镜' : '✨ 一键拆解封面')),
									// 插图回写：图出完之后才会成功，提前点会说「配图还没出完」
									outMode === 'article-illustration' && pickDraft
										? h('button', {
											type: 'button', style: S.mini, disabled: busy,
											onClick: doIllustrateWriteBack
										}, '↩ 重新回写正文')
										: null),
								h('div', { style: Object.assign({}, IS.meta, { marginTop: '5px' }) },
									outMode === 'article-illustration'
										? '选一篇文章 → 按整篇拆出几个分镜，自动填到下面；分镜数在下面调。'
										: '选一篇文章 → 通读全篇给 3 个封面方案，点一个填到下面；封面一律不写字。'),
								// 只列正文已完成的稿子，说明一句，免得用户找不到某篇文章以为坏了
								h('div', { style: Object.assign({}, IS.meta, { marginTop: '3px' }) },
									'可选 ' + pickDrafts.length + ' 篇正文已写完的文章；'
									+ '还没定稿的稿子正文还会改，暂不参与。'),
								// 封面候选：点一个才写进主题框
								coverOpts.length
									? h('div', { style: { marginTop: '8px' } },
										h('div', { style: { fontSize: '12px', fontWeight: 650, marginBottom: '6px' } },
											'选一个封面方案（点一下填进主题框）'),
										coverOpts.map((o, i) => h('button', {
											key: i, type: 'button',
											style: Object.assign({}, IS.pickCard, {
												display: 'block', width: '100%', textAlign: 'left',
												marginBottom: '6px', cursor: 'pointer'
											}),
											onClick: () => { setTheme(o); flash('已填入第 ' + (i + 1) + ' 个方案') }
										},
											h('span', { style: { fontSize: '11px', opacity: 0.65, marginRight: '7px' } },
												['主体动作', '物件特写', '环境全景'][i] || ('方案 ' + (i + 1))),
											h('span', null, o))))
									: null,
								// 拆完又换文章：主题框里还是上一篇的，必须说出来，
								// 否则用户会以为新文章已经拆过了。
								(pickDraft && briefFrom && briefFrom !== String(pickDraft))
									? h('div', { style: Object.assign({}, IS.meta, { marginTop: '5px', color: '#b54708' }) },
										'下面的内容是从 #' + briefFrom + ' 拆的，已换文章 —— 需要再点一次拆解。')
									: null,
								// 封面回写只对「选了文章」生效，说清楚写到哪，避免用户找不到图
								(pickDraft && outMode === 'article-cover')
									? h('div', { style: Object.assign({}, IS.meta, { marginTop: '5px' }) },
										'出图后自动回写为该文章封面（imgs/cover.png，已有则先备份为 cover.png.bak）')
									: null)
							: null,
						h('textarea', {
							style: Object.assign({}, S.textarea,
								usesTextbox ? { minHeight: '170px' }
									: (outMode === 'ecommerce' ? { minHeight: '140px' } : null)),
							value: usesTextbox ? sourceText : theme,
							maxLength: 3000,
							placeholder: usesTextbox
								? (outMode === 'article-illustration'
									? '选一篇文章点「一键拆分镜」，分镜会填到这里；也可以自己贴文案，按空行分段，每段一镜。'
									: '贴一段文章、一句话或一句金句。按空行分段 —— 每段默认就是一镜。')
								: outMode === 'ecommerce'
									? '例：316 不锈钢轻量保温杯，500ml，杯身磨砂，杯盖食品级 PP，24 小时保温，'
										+ '净重 280g，通勤/健身适用，四色可选。\n'
										+ '（越详细越准：规格给参数图、卖点给卖点图、场景给场景图 —— 点下面「怎么写」看全貌）'
									: '例：秋天的夕阳，一个人坐在河堤上看远处亮起的路灯',
							// 读写必须与 value 同一个判据：写错来源会让「改了框里的字但提交的还是旧的」
							onChange: (e) => (usesTextbox
								? setSourceText(e.target.value) : setTheme(e.target.value))
						}),
						// 「帮我润色主题」：**只给建议，不自动替换**。
						// 技能明文要求逐字保留主题（Do not expand, paraphrase, interpret, or add），
						// 自动改写会破坏「我写的 → 出图结果」这条对应关系。
						// 但把「受众: … 业务场景: …」这类需求说明当主题发出去，模型只能瞎猜画面 ——
						// 所以给一个**显式、可拒绝**的改写入口。漫画流不走这条（它按空行分段当分镜）。
						createMode !== 'comic'
							? h('div', { style: Object.assign({}, IS.rowWrap, { marginTop: '8px' }) },
								h('button', {
									type: 'button',
									style: Object.assign({}, S.mini, polishBusy ? IS.primaryOff : null),
									onClick: doPolishTheme
								}, polishBusy ? '润色中…' : '✨ 帮我润色主题'),
								h('span', { style: IS.meta },
									'把「需求说明」改写成「画面描述」。**改完先给你看，确认了才用**'))
							: null,
						// 电商：商品信息写法指引。**光有 placeholder 不够** —— 一输入文字它就消失了，
						// 而"该写什么"恰恰是打字时最需要的信息。所以做成可展开的常驻块 + 一键填入示例。
						outMode === 'ecommerce' && createMode !== 'comic'
							? h('div', { style: { marginTop: '9px' } },
								h('div', { style: IS.rowWrap },
									h('button', {
										type: 'button', style: S.mini,
										onClick: () => setEcGuide(!ecGuide)
									}, ecGuide ? '▾ 收起「商品信息怎么写」' : '▸ 商品信息怎么写？'),
									h('button', {
										type: 'button', style: S.mini,
										onClick: () => { setTheme(EC_INFO_EXAMPLE); setEcGuide(true) }
									}, '填入示例'),
									h('span', { style: IS.meta }, '填进去后可自由改，是普通文本')),
								ecGuide
									? h('div', {
										style: {
											marginTop: '8px', padding: '11px 12px', borderRadius: '10px',
											border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)',
											background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 3%, transparent)'
										}
									},
										h('div', { style: { fontSize: '12px', fontWeight: 650, marginBottom: '7px' } },
											'按这七项写，每项一行，越具体越好'),
										h('table', { style: { width: '100%', borderCollapse: 'collapse', fontSize: '11.5px' } },
											h('tbody', null, EC_INFO_FIELDS.map((r) => h('tr', { key: r[0] },
												h('td', { style: { padding: '4px 8px 4px 0', verticalAlign: 'top', whiteSpace: 'nowrap', fontWeight: 600 } }, r[0]),
												h('td', { style: { padding: '4px 8px 4px 0', verticalAlign: 'top', color: 'var(--dsw-alias-label-secondary)' } }, '例：' + r[1]),
												h('td', { style: { padding: '4px 0', verticalAlign: 'top', color: 'var(--dsw-alias-label-secondary)' } }, '→ ' + r[2]))))),
										h('div', { style: Object.assign({}, IS.meta, { marginTop: '9px' }) },
											'「→」是这张信息会被哪些分镜读到：写全了，参数图才有尺寸、卖点图才有卖点。'),
										h('div', { style: { marginTop: '9px' } },
											h('button', {
												type: 'button', style: S.mini,
												onClick: () => copy(EC_INFO_EXAMPLE)
											}, '复制示例文本')))
									: null)
							: null,
						// 拍摄类型：只在「摄影」出图模式下出现。
						// 领域来自技能包的 couple-photo-orchestrator（情侣/婚纱/家庭/Cosplay 人像编排）。
						outMode === 'photography' && createMode !== 'comic'
							? h('div', { style: Object.assign({}, IS.rowWrap, { marginTop: '9px' }) },
								h('span', { style: IS.label }, '拍摄类型'),
								PHOTO_TYPES.map((t) => chipBtn(t, photoType === t,
									() => setPhotoType(photoType === t ? '' : t))),
								h('span', { style: IS.meta }, '可点选，也可自己写'))
							: null,
						outMode === 'photography' && createMode !== 'comic'
							? h('div', { style: Object.assign({}, IS.rowWrap, { marginTop: '7px' }) },
								h('input', {
									style: Object.assign({}, S.search, { marginTop: 0, maxWidth: '300px' }),
									value: photoInput,
									placeholder: '或手动输入 / 修改拍摄类型，如「朋友旅行群像」',
									onChange: (e) => setPhotoInput(e.target.value),
									onKeyDown: (e) => {
										if (e.key === 'Enter') {
											e.preventDefault()
											const v = photoInput.trim()
											if (v) { setPhotoType(v); setPhotoInput('') }
										}
									}
								}),
								h('button', {
									type: 'button', style: S.mini,
									onClick: () => { const v = photoInput.trim(); if (v) { setPhotoType(v); setPhotoInput('') } }
								}, '+ 用它'),
								photoType ? h('span', { style: IS.meta }, '当前：' + photoType) : null)
							: null,
						outMode === 'photography' && createMode !== 'comic'
							? h('p', { style: Object.assign({}, IS.meta, { marginTop: '6px' }) },
								'⚠️ 这只是把「拍摄类型」当成场景约束写进提示词。技能包里真正做这件事的是 ' +
								'couple-photo-orchestrator —— 它是一套带确认关卡的多阶段编排（要 roster / 人数 / ' +
								'人物关系 / 套数 / 地点锚点），**不是一句提示词能替代的**。')
							: null,
						// 分镜数控件：凡是「一组多图」的模式都要能调（漫画流 / 电商多图 / 文章插图）。
						// 原来只对 comic 显示，于是文章插图拆完之后没法改镜数。
						batchMode
							? h('div', { style: Object.assign({}, IS.rowWrap, { marginTop: '9px' }) },
								h('span', { style: IS.label }, '分镜数'),
								h('div', { style: IS.seg },
									h('button', {
										type: 'button',
										style: Object.assign({}, IS.segBtn, panelCount === 0 ? IS.segOn : null),
										onClick: () => setPanelCount(0)
									}, '自动'),
									h('button', {
										type: 'button', style: IS.segBtn,
										onClick: () => setPanelCount(Math.max(1,
											(panelCount || (seriesPreview && seriesPreview.meta && seriesPreview.meta.produced) || 3) - 1))
									}, '−'),
									h('span', { style: { minWidth: '34px', textAlign: 'center', fontWeight: 650, fontSize: '12.5px' } },
										panelCount === 0 ? '自动' : String(panelCount)),
									h('button', {
										type: 'button', style: IS.segBtn,
										onClick: () => setPanelCount(Math.min(24,
											(panelCount || (seriesPreview && seriesPreview.meta && seriesPreview.meta.produced) || 0) + 1))
									}, '+')),
								h('button', { type: 'button', style: S.mini,
									onClick: () => doSplitPreview(false) }, '预览拆解'),
								// 智能分镜：让文本模型理解内容后重新组织每一格的画面。
								// 与「预览拆解」的区别不是快慢，是**能力** —— 确定性拆解只在
								// 已有句子边界上切，请求 5 格而只有 4 句时它凑不出来（meta.short）。
								h('button', {
									type: 'button',
									style: Object.assign({}, S.mini, splitBusy ? { opacity: 0.55 } : null),
									disabled: splitBusy,
									onClick: () => doSplitPreview(true)
								}, splitBusy ? '正在分析…' : '✨ AI 智能分镜'),
								seriesPreview && seriesPreview.meta
									? h('span', { style: IS.meta },
										'可拆 ' + seriesPreview.meta.produced + ' 镜（来源：' +
										(seriesPreview.meta.source === 'ai' ? 'AI 语义分镜'
											: seriesPreview.meta.source === 'paragraph' ? '空行段落'
											: seriesPreview.meta.source === 'sentence' ? '句子' : '—') + '）')
									: null)
							: null,
						batchMode && seriesPreview && seriesPreview.panels
							? h('div', { style: Object.assign({}, IS.meta, { marginTop: '8px', borderTop: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', paddingTop: '7px' }) },
								seriesPreview.panels.map((t, i) => h('div', { key: 'p' + i, style: { padding: '2px 0' } },
									h('div', null, '第 ' + (i + 1) + ' 镜：' + t.slice(0, 64) + (t.length > 64 ? '…' : '')),
									// 对白单独一行显示：它是**剧情信息**，不是画面描述的一部分。
									// 原文有对白却被拆丢，人物关系就会被画错（实测：熟人被画成陌生人）。
									(smartDialogues[i] || seriesPreview.dialogues && seriesPreview.dialogues[i])
										? h('div', { style: { paddingLeft: '10px', opacity: 0.85 } },
											'　台词：' + (smartDialogues[i] || seriesPreview.dialogues[i]))
										: null,
									(smartNotes[i] || seriesPreview.notes && seriesPreview.notes[i])
										? h('div', { style: { paddingLeft: '10px', opacity: 0.7, color: '#b76e00' } },
											'　后期：' + (smartNotes[i] || seriesPreview.notes[i]))
										: null)))
							: null,
						// 人物设定：智能分镜提炼出的全片固定外形。显示出来是因为它会
						// 影响每一格的画面 —— 用户看不到就会以为模型自己乱编的。
						batchMode && smartCast.length
							? h('div', { style: Object.assign({}, IS.meta, { marginTop: '8px' }) },
								castInjected.length
									? h('div', null, '人物形象（全片固定，每格共用）：')
									: null,
								castInjected.map((c, i) => h('div', { key: 'c' + i, style: { paddingLeft: '10px' } },
									'　' + c.name + '：' + c.desc)),
								// 让位说明：用户选了角色垫图时会看到这条，知道文字描述没被下发。
								// 不显示的话，用户会以为垫图之外还叠了一份描述（或者反过来）。
								castCovered.length
									? h('div', { style: { marginTop: '3px', color: '#b76e00' } },
										'　已由角色垫图锚定，不再注入文字描述：' +
										castCovered.map((c) => c.name).join('、'))
									: null)
							: null,
						// 确定性路线的语义与智能分镜不同，得说清楚：
						// 它**逐字保留原文**（对白本来就在文字里，不需要客户端再合并一次），
						// 台词只是提取出来给你看；后期备注它不解析（归属需要理解内容）。
						batchMode && seriesPreview && seriesPreview.meta
							&& seriesPreview.meta.splitter === 'deterministic'
							? h('p', { style: Object.assign({}, IS.meta, { marginTop: '6px' }) },
								'确定性拆解逐字保留原文：对白已在画面文字里，上面只是提取出来给你看；'
								+ '拍摄建议这类后期要求它不解析（要解析请用「AI 智能分镜」）。')
							: null,
						// 画内对白开关：关掉则只出画面，对白仍记录在案（留给后期字幕）。
						// 默认开 —— 漫画的对白本来就在格子里。
						batchMode && smartPanels.length
							? h('div', { style: Object.assign({}, IS.rowWrap, { marginTop: '8px' }) },
								h('span', { style: IS.label }, '画内对白'),
								chipBtn('画进格子', withDialogue, () => setWithDialogue(!withDialogue)),
								h('span', { style: IS.meta },
									withDialogue
										? '对白会写进这一格的提示词，由模型画进画面'
										: '画面里不出现文字，对白只留在分镜记录里（后期加字幕用）'))
							: null,
						batchMode && seriesPreview && seriesPreview.meta && seriesPreview.meta.short
							? h('p', { style: Object.assign({}, IS.meta, { color: '#b76e00', marginTop: '7px' }) },
								'这段文字只能确定性地拆出 ' + seriesPreview.meta.produced + ' 镜。要拆成 ' +
								seriesPreview.meta.requested + ' 镜，得把内容**展开成多个场景** —— 那是语义创作，' +
								'拆解器不硬凑（硬凑只能产出几张几乎一样的图）。这一步该由 Agent 做。')
							: null
					]),

					sec('3', '画幅比例与情绪',
						h('span', { style: { marginLeft: 'auto', fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' } },
							moods.length ? '已选 ' + moods.length + ' 个情绪' : '情绪可多选'), [
						h('div', { style: Object.assign({}, IS.rowWrap, { marginBottom: '8px' }) },
							RATIO_PRESETS.map((r) => chipBtn(r.label + ' ' + r.v, ratio === r.v,
								() => setRatio(ratio === r.v ? '' : r.v)))),
						h('div', { style: IS.rowWrap },
							h('input', {
								style: Object.assign({}, S.search, { marginTop: 0, maxWidth: '238px' }),
								value: ratio,
								placeholder: '自定义画幅：16:9 / 3:2 / 1024x1024',
								onChange: (e) => setRatio(e.target.value)
							}),
							ratio ? h('button', { type: 'button', style: S.mini, onClick: () => setRatio('') }, '✕ 清除') : null,
							ratio ? h('span', { style: IS.meta }, ratioSizeHint(ratio)) : null),
						h('div', { style: Object.assign({}, IS.rowWrap, { marginTop: '8px' }) },
							MOODS.map((m) => chipBtn(m, moods.includes(m), () => toggleMood(m))),
							// 自定义情绪：技能允许「用户明确指定」，只是禁止 AI 生造非标复合长句
							customMoods.map((m) => h('button', {
								key: 'c' + m, type: 'button',
								style: Object.assign({}, IS.chip, IS.chipOn),
								onClick: () => toggleMood(m), title: '自定义情绪 · 点击移除'
							}, m + ' ✕'))),
						h('div', { style: Object.assign({}, IS.rowWrap, { marginTop: '8px' }) },
							h('input', {
								style: Object.assign({}, S.search, { marginTop: 0, maxWidth: '238px' }),
								value: moodInput,
								placeholder: '自定义情绪：如「压抑」「宿命感」',
								onChange: (e) => setMoodInput(e.target.value),
								onKeyDown: (e) => { if (e.key === 'Enter') { e.preventDefault(); addMood() } }
							}),
							h('button', { type: 'button', style: S.mini, onClick: addMood }, '+ 添加'),
							h('span', { style: IS.meta },
								fusionOn
									? '技能规定默认从 15 个预设里选；自定义词是你明确指定的，按技能允许 —— 但别写成生造的复合长句'
									: '技能无此参数，走「附加约束」通道'))
					]),

					sec('4', '视觉资产与风格搭配',
						h('div', { style: { marginLeft: 'auto', display: 'flex', gap: '10px', alignItems: 'center' } },
							h('label', {
								style: { display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '12px', cursor: 'pointer', fontWeight: fusionOn ? 650 : 400 }
							},
								h('input', {
									type: 'checkbox', checked: fusionOn,
									onChange: (e) => setFusionOn(e.target.checked)
								}), '风格融合'),
							h('button', { type: 'button', style: S.mini, onClick: randomPick }, '🎲 智能随机抽卡'),
							h('button', { type: 'button', style: S.mini, onClick: clearAll }, '✦ 一键清空')), [
						fusionOn
							? h('p', { style: Object.assign({}, IS.meta, { marginBottom: '9px' }) },
								'风格融合：给「角色」和「场景」各指定一套视觉语言（编号或名称），' +
								'让两者在同一画面里**独立共存** —— 缩微摄影尺度反差、物理光影统一、不许磨成平庸的混合风。' +
								'场景风格也可以直接写名称，如「写实」。')
							: null,
						h('div', { style: Object.assign({}, IS.rowWrap, { marginBottom: '8px' }) },
							h('span', { style: IS.label }, '自建图库垫图'),
							h('span', { style: IS.meta }, '可选 · 出图时保持主体视觉一致'),
							h('button', { type: 'button', style: S.mini, onClick: () => openPicker('assets') }, '+ 添加自建资产')),
						// 图库目录没挂载时，挂载面板就放在这里 ——
						// 它本来就属于「自建图库」，不该只在别处的一个提示里被提及
						!libReady ? mountPanel() : null,
						// 电商图：商品图上传放在最前面 —— 在这个模式下它是主体，不是可选项
						outMode === 'ecommerce'
							? h('div', {
								style: {
									border: '1px dashed var(--dsw-alias-border-l1)', borderRadius: '10px',
									padding: '11px 12px', marginBottom: '9px',
									background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 3%, transparent)'
								}
							},
								h('div', { style: { fontSize: '12.5px', fontWeight: 650, marginBottom: '5px' } },
									Req(), '① 上传商品图'),
								h('p', { style: Object.assign({}, IS.meta, { marginBottom: '8px' }) },
									'上传你要卖的那张商品照片，它会作为**主体参考**参与出图（让模型照着这个商品画，' +
									'而不是凭空编一个）。**只用于本次生成**：文件落在工作区临时目录，不进资产库、' +
									'不进挑选器。要长期复用请用下面的「存入资产库」归到道具库。'),
								h('div', { style: IS.rowWrap },
									h('label', {
										style: Object.assign({}, IS.primary, IS.segBtn,
											{ display: 'inline-flex', alignItems: 'center', cursor: 'pointer' })
									},
										h('input', {
											type: 'file', accept: 'image/*', multiple: true,
											style: { display: 'none' }, onChange: onPickFiles
										}), uploadBusy ? '上传中…' : '📎 选择商品图'),
									uploads.map((u) => h('span', {
										key: u.relPath,
										style: Object.assign({}, IS.chip, IS.chipOn, { cursor: 'default' })
									},
										u.name + ' · ' + Math.round((u.bytes || 0) / 1024) + 'KB',
										h('button', {
											type: 'button',
											style: { border: 0, background: 'transparent', color: 'inherit', cursor: 'pointer', padding: '0 0 0 6px' },
											onClick: () => setUploads((cur) => cur.filter((x) => x.relPath !== u.relPath))
										}, '✕'))),
									uploads.length ? null : h('span', { style: IS.meta }, '还没选（最多 6 张）')))
							: null,
						assetRefs.length === 0
							? h('div', {
								style: { border: '1px dashed var(--dsw-alias-border-l1)', borderRadius: '10px', padding: '14px', textAlign: 'center', color: 'var(--dsw-alias-label-secondary)', fontSize: '12px', marginBottom: '8px' }
							}, '点击添加自建资产（角色 CH / 道具 PR / 场景 SCN，可多选）')
							: h('div', { style: Object.assign({}, IS.rowWrap, { marginBottom: '8px' }) },
								assetRefs.map((r) => h('button', {
									key: r.id, type: 'button', style: Object.assign({}, IS.chip, IS.chipOn),
									onClick: () => useAsset(r), title: '点击移除'
								}, r.id + ' ' + (r.name || '') + ' ✕')),
								h('button', { type: 'button', style: S.mini, onClick: () => setAssetRefs([]) }, '清空垫图')),
						// 四张排一行（融合未开时是三张，用三列填满，不留空槽）
						h('div', {
							style: Object.assign({}, IS.pickGrid, {
								gridTemplateColumns: fusionOn
									? 'repeat(4, minmax(0, 1fr))' : 'repeat(3, minmax(0, 1fr))'
							})
						},
							pickCard('图型', sel.layout, 'layout', '可选 161'),
							pickCard(fusionOn ? '角色风格' : '风格', sel.style, 'style', '可选 324', true),
							fusionOn ? h('button', {
								type: 'button', style: IS.pickCard, onClick: () => openPicker('scene')
							},
								sceneStyle && isStyleId(sceneStyle)
									? h('div', { style: Object.assign({}, IS.pickThumb, { display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '11px' }) }, sceneStyle)
									: h('div', { style: Object.assign({}, IS.pickThumb, { display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' }) }, '可选（风格/写实）'),
								h('div', { style: IS.label }, Req(), '场景风格' + (sceneStyle ? '' : '（未选）')),
								sceneStyle
									? h('div', { style: IS.name }, sceneStyleLabel().title)
									: h('div', { style: IS.meta }, '点击选择'))
								: null,
							pickCard('主题色', sel.color, 'color', '可选 36'))
					]),

					// 融合模式不垫编号参考图：契约是靠文字把两套风格各自完整展开，
					// 而且两张风格图谁对应角色、谁对应场景在接口层没法表达
					fusionOn ? h('p', { style: Object.assign({}, IS.meta, { margin: 0 }) },
						'风格融合不走「编号参考图」：技能要求把两套风格的特征**逐字完整写进提示词**，' +
						'而不是靠垫图（垫图还会把样图里的主体一起带进来）。自建资产垫图仍然可用。')
						: h('div', null,
							h('div', { style: IS.rowWrap },
								h('span', { style: IS.label }, '编号参考图'),
								seg([{ v: 'on', label: '垫入参考图' }, { v: 'off', label: '只给文字' }],
									withRef ? 'on' : 'off',
									(v) => { const b = v === 'on'; setWithRef(b); setArms(b ? 'ref' : 'text') }),
								h('span', { style: IS.meta }, sel.style ? '该风格的样图' : '先选一个风格')),
							h('p', { style: Object.assign({}, IS.meta, { margin: '5px 0 0' }) },
								dec.activation_source
									? decisionText(dec)
									: (sel.style ? '正在查能力判定…' : '选中风格后，这里会显示技能对该风格的建议（要不要特征词、要不要垫图）')),
							h('p', { style: Object.assign({}, IS.meta, { margin: '3px 0 0' }) },
								'垫参考图能让模型认准画风，但可能把样图里的主体一起带进画面 —— 预研实测过；反之纯文字对「极简 / 涂鸦」这类画法容易退化成精细插画。')),

					h('div', { style: IS.stickBar },
						// 缺风格时**真的不给发请求**，并直接把引导说在按钮上 ——
						// 原来是"只把颜色调灰、点了照样发"，用户拿到的是后端那句冷冰冰的
						// styleId required，而不是这里写好的提示。看着禁用、行为不禁用，最费解。
						!styleReady && !busy
							? h('button', {
								type: 'button',
								style: Object.assign({}, IS.primary, IS.primaryOff,
									{ flex: '1 1 auto', cursor: 'not-allowed' }),
								onClick: () => { flash('还差一步：选一个风格编号'); goTab('风格库') }
							}, '⚡ 先选风格，再开始创作')
							: h('button', {
								type: 'button',
								style: Object.assign({}, IS.primary,
									(busy ||
										(fusionOn && !sceneStyle.trim()) ||
										(!batchMode && outMode === 'ecommerce' && !uploads.length && !assetRefs.length) ||
										(batchMode ? !(usesTextbox ? sourceText : theme).trim()
											: !theme.trim()))
										? IS.primaryOff : null,
									{ flex: '1 1 auto' }),
								onClick: doGenerate
							}, busy ? '提交中…'
								: createMode === 'stepwise' ? '⚡ 生成提示词'
									: createMode === 'comic' ? '🎬 生成整组漫画'
										: (outMode === 'ecommerce' && ecMulti)
											? '🛒 生成 ' + ecCount + ' 张详情页图'
											: '⚡ 开始创作'),
						h('button', { type: 'button', style: S.btn, onClick: () => doPreview() }, '预览提示词'))
				),

				h('div', { style: IS.previewCol },
					h('div', { style: Object.assign({}, IS.rowWrap, { marginBottom: '12px' }) },
						h('span', { style: { fontWeight: 650 } }, batchMode ? '分镜板' : '渲染预览'),
						h('span', { style: Object.assign({}, S.tag, { marginLeft: 'auto' }) },
							batchMode
								? (comicPanels.length + ' 张 · 已完成 ' + comicDone)
								: (effMode === 'graphic-text' ? '图文模式' : '纯图模式'))),
					// 漫画流 / 电商详情页多图：右栏是分镜板（每格一张，完成即出图），而不是单张最新图
					batchMode ? comicBoard : (
					latest
						? h('div', { style: IS.previewBox },
							h('img', {
								style: { width: '100%', borderRadius: '10px', display: 'block', cursor: 'zoom-in' },
								src: '/api/workbench/image-asset?p=' + encodeURIComponent(latest.rel_path) + '&from=workspace',
								alt: 'latest-output',
								onClick: () => openLightbox(
									'/api/workbench/image-asset?p=' + encodeURIComponent(latest.rel_path) + '&from=workspace',
									'#' + latest.job_id + ' · ' + (latest.style_id || ''),
									(latest.width ? latest.width + '×' + latest.height + ' · ' : '') +
									(latest.created_at || '') + ' · 点击看大图')
							}),
							h('div', { style: Object.assign({}, IS.rowWrap, { marginTop: '10px' }) },
								h('span', { style: IS.meta },
									'#' + latest.job_id + ' · ' + (latest.style_id || '—') +
									(latest.width ? ' · ' + latest.width + '×' + latest.height : '')),
								h('a', {
									style: S.mini,
									href: '/api/workbench/image-asset?p=' + encodeURIComponent(latest.rel_path) + '&from=workspace',
									download: 'job' + latest.job_id + '-' + latest.arm + '.png',
									target: '_blank', rel: 'noreferrer'
								}, '下载'),
								h('button', {
									type: 'button', style: S.mini,
									onClick: () => { setSaveTarget(latest); setSaveName(''); setSaveCat('characters') }
								}, '存入资产库')))
						: previewJob
							// 已提交、还没出图：显示进度，别继续显示"准备开始生成"
							? h('div', {
								style: Object.assign({}, IS.previewBox, {
									textAlign: 'center', padding: '52px 20px',
									border: '1px dashed var(--dsw-alias-border-l1)'
								})
							},
								previewJob.status === 'failed'
									? h('div', null,
										h('div', { style: { fontSize: '26px', marginBottom: '8px' } }, '⚠️'),
										h('div', { style: { fontWeight: 650, marginBottom: '6px', color: '#b42318' } }, '生成失败'),
										h('div', { style: Object.assign({}, IS.meta, { wordBreak: 'break-word' }) },
											String(previewJob.error || '未知原因').slice(0, 220)))
									: h('div', null,
										h('div', { style: { fontSize: '30px', marginBottom: '10px' } },
											previewJob.status === 'queued' ? '⏳' : '🎨'),
										h('div', { style: { fontWeight: 650, marginBottom: '6px', color: '#b76e00' } },
											(previewJob.status === 'queued' ? '排队中' : '生成中')
											+ '… ' + previewElapsed + 's'),
										h('div', { style: IS.meta },
											'任务 #' + previewJob.id + ' · 一般 30–70 秒'),
										h('div', { style: Object.assign({}, IS.meta, { marginTop: '8px', maxWidth: '380px', marginLeft: 'auto', marginRight: 'auto', textAlign: 'left', opacity: 0.75 }) },
											'主题：' + String(previewJob.theme || '').slice(0, 60) + (String(previewJob.theme || '').length > 60 ? '…' : '')),
										// 提交后迟迟不转 running → 后台进程多半没起来，给一条能自救的路
										(previewJob.status === 'queued' && previewElapsed > 25)
											? h('div', { style: { marginTop: '12px' } },
												h('div', { style: { fontSize: '12px', color: '#b42318', marginBottom: '6px' } },
													'一直停在「排队中」说明后台生成进程没起来'),
												h('button', {
													type: 'button', style: S.btn,
													onClick: async () => {
														try {
															const r = await apiPost('/api/workbench/image-run', { jobId: previewJob.id })
															if (!r.ok) throw new Error(r.error || '启动失败')
															flash('已重新拉起生成进程')
															await reload()
														} catch (e) { flash(String((e && e.message) || e)) }
													}
												}, '重试启动'))
											: null))
							: h('div', { style: Object.assign({}, IS.previewBox, { textAlign: 'center', padding: '46px 20px' }) },
								h('div', { style: { fontSize: '30px', marginBottom: '10px' } }, '🖼'),
								h('div', { style: { fontWeight: 650, marginBottom: '6px' } }, '准备开始生成'),
								h('div', { style: IS.meta },
									'左侧选好风格与主题，点底部按钮即可；也可以先「预览提示词」看看最终会发出去什么。'),
								h('div', { style: Object.assign({}, IS.meta, { marginTop: '6px' }) },
									'这里只显示**本次**创作的结果。想回看历史作品，去「我的创作」。'))),
					h('div', { style: IS.previewBox },
						h('div', { style: { fontSize: '12px', fontWeight: 600, color: 'var(--dsw-alias-label-secondary)', marginBottom: '6px' } },
							'生成队列' + (pending ? '（进行中 ' + pending + '）' : '')),
						jobs.length === 0
							? h('div', { style: S.empty }, '还没有生成任务')
							: jobs.slice(0, 12).map((j) => h('div', { key: j.id, style: IS.jrow },
								h('span', { style: IS.idBadge }, '#' + j.id),
								h('span', {
									style: Object.assign({}, IS.status, { color: IS_STATUS_COLOR[j.status] || 'inherit' })
								}, IS_STATUS_ZH[j.status] || j.status),
								h('span', { style: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
									(j.style_id || '—') + ' · ' + (j.theme || '')),
								h('span', { style: IS.meta }, j.n_images ? j.n_images + ' 张' : ''),
								h('button', { type: 'button', style: S.mini, onClick: () => rerun(j) }, '重跑'),
								j.error ? h('span', { style: { color: '#b42318', fontSize: '11px' } }, String(j.error).slice(0, 60)) : null)))
				)
			)

			// ── 资产库 ──
			// 漫画流是**一次创作 = 一个数据对象**：一组的 N 张归成一张卡（带张数角标），
			// 点开在同一个界面里看全部分镜。按分镜拆成 N 个独立资产会把一次创作打散，
			// 时间线、系列标题、镜序全丢了。
			// ⚠️ 角色 / 道具 / 场景的**基准图生成**（noStyle 任务）不进「我的创作」——
			// 它们已经归档在「角色资产库」里，再列一遍就是重复。
			// **在数据入口处过滤**，而不是在渲染时滤：否则统计、筛选数量会与卡片对不上
			// （「全部 9」但只看得到 7 张，用户会开始怀疑整个面板）。
			const creativeAssets = assets.filter((a) => {
				let p = {}
				try { p = JSON.parse((a && a.job_params) || '{}') } catch (e) { p = {} }
				return !p.noStyle
			})
			const seriesGroups = (function () {
				const g = {}
				creativeAssets.forEach((a) => {
					if (a.series_id) (g[a.series_id] = g[a.series_id] || []).push(a)
				})
				const meta = {}
				;(seriesList || []).forEach((s) => { meta[s.id] = s })
				return Object.keys(g).map((k) => ({
					id: Number(k),
					items: g[k].slice().sort((x, y) => (x.panel_index || 0) - (y.panel_index || 0)),
					meta: meta[k] || null
				})).sort((a, b) => b.id - a.id)
			})()
			const looseAssets = creativeAssets.filter((a) => !a.series_id)
			// 出图模式筛选。**早期任务里没存 outMode**（那时只存了技能模式与构图要求），
			// 所以：新任务直接读；老任务按能确定的线索回推；推不出的归到「早期任务」——
			// 不硬猜成某个具体模式，否则筛选结果就是在撒谎。
			const MODE_LABEL = {
				'pure-image': '纯图', 'graphic-text': '图文', poster: '海报',
				'article-illustration': '文章插图', 'article-cover': '文章封面',
				photography: '摄影', ecommerce: '电商图', fusion: '风格融合', unknown: '早期任务'
			}
			const assetOutMode = (a) => {
				let p = {}
				try { p = JSON.parse((a && a.job_params) || '{}') } catch (e) { p = {} }
				if (p.outMode) return p.outMode
				if (p.fusionOn) return 'fusion'
				const c = String(p.constraint || '')
				if (c.indexOf('海报构图') >= 0) return 'poster'
				if (c.indexOf('封面构图') >= 0) return 'article-cover'
				if (c.indexOf('写实摄影质感') >= 0) return 'photography'
				if (p.mode === 'graphic-text') return 'graphic-text'
				if (p.mode === 'pure-image') return 'pure-image'
				return 'unknown'
			}
			const modeOfGroup = (g) => (g.items[0] ? assetOutMode(g.items[0]) : 'unknown')
			// 查看 tab：**按出图模式分类** —— 不再混入「漫画流 / 单图」这类形态维度。
			// 形态是"一次出了几张"，模式是"这是哪种图"，两个维度混在一排里会互相干扰。
			const inAssetFilter = (mode) => !assetFilter || mode === assetFilter
			const shownGroups = seriesGroups.filter((g) => inAssetFilter(modeOfGroup(g)))
			const shownLoose = looseAssets.filter((a) => inAssetFilter(assetOutMode(a)))
			// 「我的创作」是**一条时间线**，系列卡与单图卡必须混排。
			// 原写法是 `shownGroups.map(...).concat(shownLoose.map(...))` —— 两段拼接，
			// 于是刚出的单图会被排到很久以前的漫画流下面，看着像没排序。
			// 系列的取时用**组内最后一张**：那才是这组创作完成的时间（首张是开始时间）。
			const cardTimeOfGroup = (g) => {
				let t = ''
				g.items.forEach((a) => { const v = String(a.created_at || ''); if (v > t) t = v })
				return t
			}
			// created_at 是 'YYYY-MM-DD HH:MM:SS'，字符串比较即时间比较（零填充，可直接比）
			const assetCards = shownGroups
				.map((g) => ({ t: cardTimeOfGroup(g), group: g, asset: null }))
				.concat(shownLoose.map((a) => ({ t: String(a.created_at || ''), group: null, asset: a })))
				.sort((x, y) => (x.t < y.t ? 1 : (x.t > y.t ? -1 : 0)))
			// 哪些是「没存 outMode、靠回推」的 —— 单独数出来，界面上要说清楚
			const inferredCount = creativeAssets.filter((a) => {
				let p = {}
				try { p = JSON.parse((a && a.job_params) || '{}') } catch (e) { p = {} }
				return !p.outMode
			}).length
			// 统计口径（两个粒度不能混）：
			//   · 资产总数 / 电商图 / 漫画图 / 其他 —— 按**卡**算。因为「一次创作 = 一个数据对象」：
			//     一个漫画流 6 张是 **1 个资产**，不是 6 个。
			//   · 任务数 / 今日生成数量 —— 按**张**（任务）算，这才是它们该有的粒度。
			const assetStat = (function () {
				const cards = seriesGroups.length + looseAssets.length
				let ec = 0, comic = 0
				seriesGroups.forEach((g) => { if (modeOfGroup(g) === 'ecommerce') ec += 1; else comic += 1 })
				looseAssets.forEach((a) => { if (assetOutMode(a) === 'ecommerce') ec += 1 })
				const d = new Date()
				const key = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
					+ '-' + String(d.getDate()).padStart(2, '0')
				return {
					cards, ec, comic, other: Math.max(0, cards - ec - comic),
					today: creativeAssets.filter((a) => String(a.created_at || '').slice(0, 10) === key).length
				}
			})()
			// 查看 tab = **与出图模式控件同一套顺序与命名**（纯图 / 图文 / 海报 / 文章插图 /
			// 文章封面 / 摄影 / 电商图）。两处口径必须一致，否则会出现
			// 「出图模式里叫电商图、资产库筛选里叫 ecommerce」这种同名不同写法的分裂。
			// 数量为 0 的模式**照样显示**（灰掉）：它告诉用户"这个模式存在，你还没有"，
			// 比让 tab 列表随数据忽长忽短更好理解。
			const STUDIO_MODES = ['pure-image', 'graphic-text', 'poster',
				'article-illustration', 'article-cover', 'photography', 'ecommerce']
			const filterChips = (function () {
				const counts = {}
				seriesGroups.forEach((g) => { const k = modeOfGroup(g); counts[k] = (counts[k] || 0) + 1 })
				looseAssets.forEach((a) => { const k = assetOutMode(a); counts[k] = (counts[k] || 0) + 1 })
				const chips = [{ v: '', label: '全部', n: seriesGroups.length + looseAssets.length }]
				STUDIO_MODES.forEach((k) => {
					chips.push({ v: k, label: MODE_LABEL[k] || k, n: counts[k] || 0 })
				})
				// 风格融合是**开关**（不是出图模式），有数据时才追加。
				// 「早期任务 / 未标注」不再单独给 tab —— 那是个数据质量问题，不是一种图；
				// 单独给它一个筛选按钮，等于把一个历史遗留问题当成产品分类展示。
				if (counts.fusion > 0) chips.push({ v: 'fusion', label: MODE_LABEL.fusion, n: counts.fusion })
				return chips
			})()
			const assetThumb = (a, label, sub) => h('div', { key: 'a' + a.id, style: IS.card },
				h('img', {
					style: Object.assign({}, IS.thumb, { cursor: 'zoom-in' }),
					src: '/api/workbench/image-asset?p=' + encodeURIComponent(a.rel_path) + '&from=workspace',
					loading: 'lazy', alt: 'asset-' + a.id,
					onClick: () => openLightbox(
						'/api/workbench/image-asset?p=' + encodeURIComponent(a.rel_path) + '&from=workspace',
						label, sub || '点击看大图')
				}),
				h('div', { style: IS.name }, label),
				h('div', { style: IS.meta }, sub),
				h('div', { style: IS.row },
					h('a', {
						style: S.mini, href: '/api/workbench/image-asset?p=' + encodeURIComponent(a.rel_path) + '&from=workspace',
						download: 'job' + a.job_id + '-' + a.arm + '.png', target: '_blank', rel: 'noreferrer'
					}, '下载'),
					h('button', {
						type: 'button', style: S.mini,
						onClick: () => { setSaveTarget(a); setSaveName(''); setSaveCat('characters') }
					}, '存入资产库'),
					h('button', {
						type: 'button', style: Object.assign({}, S.mini, { color: '#b42318' }),
						onClick: () => doDeleteAsset(a)
					}, '删除')))
			// 删除：**必须让用户确认，而且要说清删的是什么、几张**。
			// 一个裸的「确定要删除吗」，用户不知道自己删的是 1 张还是一组 6 张，也无法判断后果。
			const doDeleteAsset = async (a) => {
				if (!window.confirm('删除这张生成物？\n\n' + (a.style_id || '—') + '\n' +
					String(a.theme || '').slice(0, 60) +
					'\n\n磁盘上的图片文件会一并删除，不可恢复。')) return
				try {
					const r = await apiPost('/api/workbench/image-jobs',
						{ action: 'delete-asset', assetId: a.id })
					if (!r.ok) throw new Error(r.error || '删除失败')
					flash('已删除（含 ' + (r.filesRemoved || 0) + ' 个文件）')
					await reload()
					await reloadSeries()
				} catch (e) { flash(String((e && e.message) || e)) }
			}
			const doDeleteSeries = async (g) => {
				if (!window.confirm('删除整组？\n\n#' + g.id + '　共 ' + g.items.length + ' 张\n' +
					'\n整组的分镜与图片文件都会删除，不可恢复。')) return
				try {
					const r = await apiPost('/api/workbench/image-jobs',
						{ action: 'delete-series', seriesId: g.id })
					if (!r.ok) throw new Error(r.error || '删除失败')
					flash('已删除整组（' + (r.jobCount || 0) + ' 个任务 / ' + (r.filesRemoved || 0) + ' 个文件）')
					await reload()
					await reloadSeries()
				} catch (e) { flash(String((e && e.message) || e)) }
			}
			const assetView = h('div', { style: IS.flexCol },
				h('div', { style: S.head },
					h('h1', { style: S.h1 }, '我的创作'),
					h('p', { style: S.sub },
						'这里放**创作产出**：漫画流、电商详情页、单张出图。' +
						'角色 / 道具 / 场景的基准图不在其中 —— 它们已归在「角色资产库」，再列一遍是重复。')
				),
				h('div', { style: S.body },
					h('div', { style: IS.row },
						h('div', { style: IS.stat }, h('div', { style: IS.statN }, String(assetStat.cards)), h('div', { style: IS.statL }, '资产总数')),
						h('div', { style: IS.stat }, h('div', { style: IS.statN }, String(jobs.length)), h('div', { style: IS.statL }, '任务数')),
						h('div', { style: IS.stat }, h('div', { style: IS.statN }, String(assetStat.ec)), h('div', { style: IS.statL }, '电商图')),
						h('div', { style: IS.stat }, h('div', { style: IS.statN }, String(assetStat.comic)), h('div', { style: IS.statL }, '漫画图')),
						h('div', { style: IS.stat }, h('div', { style: IS.statN }, String(assetStat.other)), h('div', { style: IS.statL }, '其他')),
						h('div', { style: IS.stat }, h('div', { style: IS.statN }, String(assetStat.today)), h('div', { style: IS.statL }, '今日生成数量'))),
					h('p', { style: Object.assign({}, IS.meta, { marginTop: '6px' }) },
						'资产按**卡**计（一次创作 = 一个数据对象：一个漫画流 6 张算 1 个资产）；'
						+ '任务数与今日生成数量按**张**计。累计计费 ' +
						(usage ? usage.totalCalls : '—') + ' 张（本地账本，接口没有配额端点）。'),
					h('div', { style: IS.subTabs },
						h('span', { style: Object.assign({}, IS.meta, { alignSelf: 'center', marginRight: '2px' }) }, '查看：'),
						filterChips.map((f) => h('button', {
							key: 'f' + f.v, type: 'button',
							style: Object.assign({}, IS.pill, assetFilter === f.v ? IS.pillOn : null,
								(f.n === 0 && f.v !== '') ? { opacity: 0.42 } : null),
							onClick: () => setAssetFilter(f.v)
						}, f.label + ' ' + f.n))),
					inferredCount > 0
						? h('p', { style: Object.assign({}, IS.meta, { marginTop: '6px' }) },
							'出图模式从 2026-10-08 起随任务记录。更早的 ' + inferredCount +
							' 张是按「技能模式 + 构图要求」回推的：海报 / 文章封面 / 摄影 / 风格融合都能准确定位，' +
							'但**「纯图」与「文章插图」在旧数据里无法区分**（两者的技能模式与约束完全相同），' +
							'统一按「纯图」计。')
						: null,
					creativeAssets.length === 0
						? h('div', { style: S.empty }, '还没有生成物')
						: (shownGroups.length + shownLoose.length) === 0
							? h('div', { style: S.empty }, '这个筛选下没有生成物')
							: h('div', { style: IS.grid },
								assetCards.map((c) => (c.group
									? h('div', {
										key: 's' + c.group.id, style: IS.card,
										onClick: () => setPanelView(c.group)
									},
										h('div', { style: { position: 'relative', cursor: 'zoom-in' } },
											h('img', {
												style: IS.thumb, loading: 'lazy', alt: 'series-' + c.group.id,
												src: '/api/workbench/image-asset?p=' + encodeURIComponent(c.group.items[0].rel_path) + '&from=workspace'
											}),
											h('span', { style: IS.badgeOn }, '漫画流 ' + c.group.items.length + ' 张')),
										h('div', { style: IS.name },
											'漫画流 #' + c.group.id + (c.group.meta && c.group.meta.title ? ' · ' + c.group.meta.title : '')),
										h('div', { style: IS.meta },
											(MODE_LABEL[modeOfGroup(c.group)] || '—') + ' · ' +
											(c.group.items[0].style_id || '—') + ' · 点击看全部分镜'),
										h('button', {
											type: 'button',
											style: Object.assign({}, S.mini, { marginTop: '6px', color: '#b42318' }),
											onClick: (e) => { e.stopPropagation(); doDeleteSeries(c.group) }
										}, '删除整组')
									)
									: assetThumb(c.asset,
										(c.asset.style_id || '—') + ' · ' + (c.asset.arm === 'ref' ? '垫图' : '纯文字'),
										(MODE_LABEL[assetOutMode(c.asset)] || '—') + ' · ' +
										(c.asset.width && c.asset.height ? c.asset.width + '×' + c.asset.height + ' · ' : '') +
										Math.round((c.asset.bytes || 0) / 1024) + ' KB'))))
				)
			)

			// 提示词预览弹窗里的一段：标题 + 复制 + 可滚动的原文。
			// 必须定义在 return 之前 —— return 的参数列表是**表达式位置**，里面不能声明 const。
			const promptBlock = (title, text, note) => (text ? h('div', { style: { marginBottom: '13px' } },
				h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '5px' } },
					h('span', { style: { fontSize: '12px', fontWeight: 650, color: 'var(--dsw-alias-label-secondary)' } }, title),
					h('button', { type: 'button', style: S.mini, onClick: () => copy(text) }, '复制')),
				h('pre', {
					style: {
						margin: 0, padding: '10px 12px', borderRadius: '8px', fontSize: '12px', lineHeight: '1.65',
						whiteSpace: 'pre-wrap', wordBreak: 'break-word', maxHeight: '34vh', overflowY: 'auto',
						background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 5%, transparent)',
						border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)'
					}
				}, text),
				note ? h('div', { style: Object.assign({}, IS.meta, { marginTop: '4px' }) }, note) : null) : null)

			// 「设置」已提到外层 AppShell 的切换条上，各子工作台不再有这一个模块。
			const view = mod === '技能包' ? h(SkillPack, { pack: 'image' })
				: curGal ? galleryView(curGal)
					: mod === ASSET_MOD ? assetLibView
						: mod === '漫图创作' ? studioView
							: assetView

			// 二级导航在左侧边栏（由 AppShell 摆位置，见 renderSideNav）。
			// sidebar 是 shell 通过 render-prop 传下来的渲染器；没传就退化成顶部横条，
			// 保证单独渲染 ImageStudio 时也不至于没有导航。
			const nav = props.sidebar
				? h('div', {
					style: {
						flex: '0 0 176px', minWidth: 0, overflowY: 'auto',
						padding: '14px 10px',
						borderRight: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 14%, transparent)'
					}
				}, props.sidebar(MODULES, mod, goTab))
				: h('div', { style: S.tabs }, renderModMenu(MODULES, mod, goTab, menuOpen, setMenuOpen))
			return h('div', { style: { display: 'flex', flex: '1 1 auto', minHeight: 0, minWidth: 0 } },
				nav,
				h('div', { style: { flex: '1 1 auto', minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' } },
				h('div', { style: S.page },
					// 状态提示条（风格/垫图/花费）留在页面顶部，它不属于导航
					h('div', { style: S.tabs },
					h('span', { style: { marginLeft: 'auto', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' } },
						(sel.style ? '风格 ' + sel.style.id + ' · ' : '未选风格 · ') +
						(assetRefs.length ? '垫图 ' + assetRefs.length + ' 张 · ' : '') +
						'待生成 ' + pending + ' · 已出 ' + assets.length + ' 张')),
				view,
				err ? h('div', { style: S.err }, err) : null,
				drawer ? h(ImageDrawer, {
					item: drawer, catalog, layoutDoc, onClose: () => setDrawer(null),
					onPick: pick, onCopy: copy, imgUrl, onUseAsset: useAsset,
					onPreview: doPreview, hasStyle: styleReady, hasTheme: !!theme.trim(),
					onGenerate: () => goTab('漫图创作')
				}) : null,
				// 挑选抽屉：图型 / 风格 / 主题色 / 自建资产。
				// 分类与搜索与画廊**共用同一套判定**（groupOptions / filterItems），
				// 不另写一份 —— 否则「纯数字按编号精确搜」这条迟早两边不一致。
				// 自建资产的独立生成抽屉：填 → 生成 → 结果 → 存入本库，全程不离开本模块
			libGen ? h('div', { style: S.drawer },
				h('button', { type: 'button', style: S.close, onClick: () => setLibGen(null) }, '✕'),
				h('div', { style: S.drawerHead },
					h('div', { style: IS.idBadge }, '生成' + (ASSET_LABEL[libGen.catKey] || '资产')),
					h('h2', { style: { margin: '4px 0 0', fontSize: '15px' } },
						'出一张' + (ASSET_LABEL[libGen.catKey] || '资产') + '基准图'),
					h('p', { style: S.sub }, '三步走完：填 → 生成 → 存入本库。不跳去漫图创作。')),
				h('div', { style: S.drawerBody },
					!libReady ? mountPanel() : null,
					// ⚠️ 这里**不用 <label> 包 textarea**：全项目能正常输入的 textarea（漫图创作的主题框）
					// 都是裸的；label 包的都是 input。表单控件的包装方式保持与已验证可用的写法一致。
					h('div', { style: IS.field },
						h('span', { style: IS.label }, Req(), '提示词'),
						h('textarea', {
							style: Object.assign({}, S.textarea, { minHeight: '90px' }),
							value: libGen.prompt,
							placeholder: libGen.catKey === 'characters'
								? '例：一个穿黑西装的白猫侍者，戴单片眼镜，站姿端正，白底'
								: (libGen.catKey === 'props' ? '例：一只木质餐盘，浅色木纹，俯视，白底' : '例：清晨的江南水乡小巷，青石板路，薄雾'),
							onChange: (e) => libGenPatch({ prompt: e.target.value })
						})),
					h('div', { style: IS.rowWrap },
						h('span', { style: IS.label }, '参考图'),
						h('label', {
							style: Object.assign({}, IS.segBtn, { display: 'inline-flex', alignItems: 'center', cursor: 'pointer' })
						},
							h('input', {
								type: 'file', accept: 'image/*', style: { display: 'none' },
								onChange: doLibGenUpload
							}), libGen.uploadBusy ? '上传中…' : (libGen.upName ? '换一张' : '📎 上传（可选）')),
						libGen.upName
							? h('span', { style: Object.assign({}, IS.chip, IS.chipOn, { cursor: 'default' }) },
								libGen.upName,
								h('button', {
									type: 'button',
									style: { border: 0, background: 'transparent', color: 'inherit', cursor: 'pointer', padding: '0 0 0 6px' },
									onClick: () => libGenPatch({ upRel: '', upName: '' })
								}, '✕'))
							: h('span', { style: IS.meta }, '没有就留空；有实拍/草稿可以上传当垫图')),
					// 比例：按参考产品的形态 —— 只写比例本身，不带「封面 / 贴图」这类业务名
					h('div', { style: IS.rowWrap },
						h('span', { style: IS.label }, '比例'),
						LIB_RATIOS.map((v) => h('button', {
							key: 'r' + v, type: 'button',
							style: Object.assign({}, IS.segBtn, {
								display: 'inline-flex', flexDirection: 'column', alignItems: 'center',
								gap: '4px', minWidth: '52px', padding: '7px 6px',
								borderColor: libGen.ratio === v ? 'var(--dsw-alias-label-primary)' : 'transparent'
							}),
							onClick: () => libGenPatch({ ratio: v })
						}, ratioShape(v, libGen.ratio === v),
							h('span', { style: { fontSize: '11.5px' } }, v || '智能'))),
						h('input', {
							style: Object.assign({}, S.search, { marginTop: 0, maxWidth: '130px' }),
							value: libGen.ratio, placeholder: '自定义',
							onChange: (e) => libGenPatch({ ratio: e.target.value })
						})),
					h('div', { style: IS.rowWrap },
						h('span', { style: IS.label }, '风格'),
						h('span', { style: IS.meta },
							'**不需要选风格**：基准图是拿去做垫图参考的，画风由之后真正出图时决定。' +
							'这里会走「不依赖风格库」的最小拼装（图型原文 + 提示词），' +
							'不会再硬塞一个你没选过的画师风格。')),
					h('div', { style: IS.field },
						h('span', { style: IS.label }, Req(), '资产名称（存入时用）'),
						h('input', {
							style: S.search, value: libGen.name, placeholder: '例如：黑猫侍者',
							onChange: (e) => libGenPatch({ name: e.target.value })
						})),
					libGen.error ? h('div', { style: S.err }, libGen.error) : null,
					h('button', {
						type: 'button',
						style: Object.assign({}, IS.primary, (libGen.busy || !libReady) ? IS.primaryOff : null),
						onClick: doLibGen
					}, libGen.busy ? '提交中…' : (libGen.jobId ? '再生成一张' : '生成基准图')),
					// ── 进度与结果：都放在按钮下面，点了之后视线就在那里 ──
					libGen.jobId && !libGen.relPath && !libGen.error
						? h('div', {
							style: {
								marginTop: '10px', padding: '16px 12px', borderRadius: '10px', textAlign: 'center',
								border: '1px dashed var(--dsw-alias-border-l1)',
								background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent)'
							}
						},
							// 走过的秒数让这个方块"在动"，否则它看起来和卡死没区别
							h('div', { style: { fontSize: '14px', fontWeight: 650, color: '#b76e00' } },
								'⏳ ' + (IS_STATUS_ZH[libGen.jobStatus] || '生成中') + '… ' + (libGen.startedAt
									? Math.max(0, Math.round((Date.now() - libGen.startedAt) / 1000)) + 's'
									: '')),
							h('div', { style: Object.assign({}, IS.meta, { marginTop: '6px' }) },
								'任务 #' + libGen.jobId + ' · 状态 ' + (libGen.jobStatus || '—') + ' · 一般 30–60 秒'),
							// 排队超过 25 秒还没转成 running → 后台进程多半没起来，给一条能自救的路
							(libGen.jobStatus === 'queued' && libGen.startedAt
								&& (Date.now() - libGen.startedAt) > 25000)
								? h('div', { style: { marginTop: '8px' } },
									h('div', { style: { fontSize: '12px', color: '#b42318' } },
										'一直停在「排队中」说明后台生成进程没起来'),
									h('button', {
										type: 'button', style: Object.assign({}, S.mini, { marginTop: '6px' }),
										onClick: async () => {
											try {
												const r = await apiPost('/api/workbench/image-run', { jobId: libGen.jobId })
												if (!r.ok) throw new Error(r.error || '启动失败')
												flash('已重新拉起生成进程')
												await reload()
											} catch (e) { flash(String((e && e.message) || e)) }
										}
									}, '重试启动'))
								: null,
							h('div', { style: Object.assign({}, IS.meta, { marginTop: '2px' }) },
								'出图后会自动存入' + (ASSET_LABEL[libGen.catKey] || '资产库') + '，并在这里显示预览'))
						: null,
					libGen.relPath
						? h('div', { style: { marginTop: '10px' } },
							h('img', {
								style: Object.assign({}, IS.thumb, { aspectRatio: 'auto', width: '100%', cursor: 'zoom-in' }),
								src: '/api/workbench/image-asset?p=' + encodeURIComponent(libGen.relPath) + '&from=workspace',
								alt: 'lib-gen-result',
								onClick: () => openLightbox(
									'/api/workbench/image-asset?p=' + encodeURIComponent(libGen.relPath) + '&from=workspace',
									'生成结果', '点击看大图')
							}),
							libGen.saved
								? h('div', {
									style: {
										marginTop: '8px', padding: '8px 10px', borderRadius: '8px', textAlign: 'center',
										fontSize: '12.5px', background: 'color-mix(in srgb, #12b76a 14%, transparent)',
										border: '1px solid color-mix(in srgb, #12b76a 40%, transparent)'
									}
								}, '✓ 已自动存入' + (ASSET_LABEL[libGen.catKey] || '资产库') + '：' + libGen.saved)
								: h('button', {
									// 自动归档还在跑 / 或失败了，给一个手动兜底
									type: 'button',
									style: Object.assign({}, IS.primary, { marginTop: '8px' }),
									onClick: saveLibGen
								}, libGen.saveErr ? '自动归档失败，点这里重试' : '存入' + (ASSET_LABEL[libGen.catKey] || '资产库')),
							libGen.saveErr
								? h('p', { style: Object.assign({}, IS.meta, { marginTop: '6px', color: '#b42318' }) },
									libGen.saveErr)
								: h('p', { style: Object.assign({}, IS.meta, { marginTop: '6px' }) },
									'存入后会转成 webp 写进图库目录、同步镜像并刷新索引，之后就能当垫图引用。'))
						: null)) : null,
			// 主题润色确认弹窗：**原文与改写并排**，让用户能直接比对再决定。
			// 不做"自动应用 + 撤销" —— 那等于默认改掉用户写的东西。
			polishResult ? h('div', { style: IS.overlay, onClick: () => setPolishResult(null) },
				h('div', {
					style: Object.assign({}, IS.overlayCard, { maxWidth: '680px' }),
					onClick: (e) => e.stopPropagation()
				},
					h('div', { style: { fontWeight: 650, fontSize: '15px', marginBottom: '4px' } }, '主题润色建议'),
					h('div', { style: Object.assign({}, IS.meta, { marginBottom: '12px' }) },
						'模型：' + (polishResult.model || '—') + ' · 确认后才会替换你当前的主题'),
					h('div', { style: { fontSize: '12px', fontWeight: 600, opacity: .7, marginBottom: '4px' } }, '你写的'),
					h('div', {
						style: {
							padding: '10px 12px', borderRadius: '8px', fontSize: '13px', lineHeight: '1.7',
							background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 5%, transparent)',
							border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', wordBreak: 'break-word'
						}
					}, polishResult.original),
					h('div', { style: { fontSize: '12px', fontWeight: 600, opacity: .7, margin: '12px 0 4px' } }, '改写后（画面描述）'),
					h('div', {
						style: {
							padding: '10px 12px', borderRadius: '8px', fontSize: '13px', lineHeight: '1.7',
							background: 'color-mix(in srgb, #12b76a 12%, transparent)',
							border: '1px solid color-mix(in srgb, #12b76a 40%, transparent)', wordBreak: 'break-word'
						}
					}, polishResult.polished),
					h('div', { style: { display: 'flex', gap: '8px', marginTop: '16px' } },
						h('button', {
							type: 'button', style: Object.assign({}, IS.primary, { flex: '1 1 auto' }),
							onClick: () => {
								setTheme(polishResult.polished)
								setPolishResult(null)
								flash('已替换主题（原句没留，需要的话重新输入）')
							}
						}, '用这个'),
						h('button', {
							type: 'button',
							style: Object.assign({}, S.mini, { padding: '8px 18px' }),
							onClick: () => setPolishResult(null)
						}, '保持原样'))
				)) : null,
			// 提示词预览弹窗：长文本要能**读完**，所以用居中的大弹窗，而不是底部 toast
			// 选文章弹窗：列表单选（序号 / 封面 / 标题 / 赛道 / 状态），按标题查，分页。
			// 表格用 h('table') 而不是把卡片堆起来 —— 这几列就是为了横着比，
			// 竖排卡片反而看不出「哪篇是哪篇」。
			draftPicker ? h('div', {
				style: IS.overlay,
				onClick: () => setDraftPicker(false)
			},
				h('div', {
					style: Object.assign({}, IS.overlayCard, {
						maxWidth: '980px', maxHeight: '88vh', display: 'flex', flexDirection: 'column'
					}),
					onClick: (e) => e.stopPropagation()
				},
					h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '11px' } },
						h('span', { style: { fontWeight: 650, fontSize: '15px' } }, '选一篇文章'),
						h('span', { style: IS.meta }, '共 ' + draftFiltered.length + ' 篇'),
						h('button', {
							type: 'button', style: Object.assign({}, S.mini, { marginLeft: 'auto' }),
							onClick: () => setDraftPicker(false)
						}, '✕ 关闭')),
					h('div', { style: { marginBottom: '10px' } },
						h('input', {
							style: Object.assign({}, S.search, { marginTop: 0, width: '100%' }),
							value: draftQ,
							autoFocus: true,
							placeholder: '按标题搜索（也可以直接输编号，如 37）',
							onChange: (e) => { setDraftQ(e.target.value); setDraftPage(1) }
						})),
					h('div', { style: { flex: '1 1 auto', overflowY: 'auto' } },
						draftRows.length
							? h('table', { style: { width: '100%', borderCollapse: 'collapse', fontSize: '12.5px' } },
								h('thead', null, h('tr', null,
									['序号', '封面', '标题', '赛道', '状态', ''].map((t, i) => h('th', {
										key: i,
										style: {
											textAlign: 'left', padding: '7px 9px', fontWeight: 650,
											position: 'sticky', top: 0, whiteSpace: 'nowrap',
											background: 'var(--dsw-alias-bg-primary, #fff)',
											borderBottom: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 16%, transparent)'
										}
									}, t)))),
								h('tbody', null, draftRows.map((d) => {
									const on = String(d.id) === String(pickDraft)
									return h('tr', {
										key: String(d.id),
										style: {
											cursor: 'pointer',
											background: on
												? 'color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent)'
												: 'transparent'
										},
										onClick: () => {
											setPickDraft(String(d.id))
											setBriefFrom('')
											setCoverOpts([])
											setDraftPicker(false)
										}
									},
										h('td', { style: { padding: '7px 9px', opacity: 0.7, whiteSpace: 'nowrap' } }, '#' + d.id),
										h('td', { style: { padding: '5px 9px' } },
											coverUrl(d)
												? h('img', {
													src: coverUrl(d), alt: '',
													style: {
														width: '64px', height: '36px', objectFit: 'cover',
														borderRadius: '5px', display: 'block'
													}
												})
												: h('span', {
													style: Object.assign({}, IS.meta, { fontSize: '11px' })
												}, '无封面')),
										h('td', { style: { padding: '7px 9px', fontWeight: on ? 650 : 400 } },
											d.title || '(无标题)'),
										h('td', { style: { padding: '7px 9px', opacity: 0.75, whiteSpace: 'nowrap' } },
											d.track || '—'),
										h('td', { style: { padding: '7px 9px' } },
											h('span', { style: S.tag }, DRAFT_STAGE_ZH[d.status] || d.status)),
										h('td', { style: { padding: '7px 9px', whiteSpace: 'nowrap' } },
											on ? h('span', { style: { fontWeight: 650 } }, '✓ 已选') : null))
								})))
							: h('div', { style: Object.assign({}, IS.meta, { padding: '26px 0', textAlign: 'center' }) },
								draftQTrim ? '没有标题匹配「' + draftQ + '」的文章' : '还没有正文已写完的文章')),
					draftPages > 1
						? h('div', {
							style: {
								display: 'flex', alignItems: 'center', gap: '8px',
								justifyContent: 'center', paddingTop: '11px'
							}
						},
							h('button', {
								type: 'button', style: S.mini, disabled: draftPageSafe <= 1,
								onClick: () => setDraftPage(Math.max(1, draftPageSafe - 1))
							}, '‹ 上一页'),
							h('span', { style: IS.meta }, draftPageSafe + ' / ' + draftPages),
							h('button', {
								type: 'button', style: S.mini, disabled: draftPageSafe >= draftPages,
								onClick: () => setDraftPage(Math.min(draftPages, draftPageSafe + 1))
							}, '下一页 ›'))
						: null))
				: null,
			promptModal ? h('div', { style: IS.overlay, onClick: () => setPromptModal(null) },
				h('div', {
					style: Object.assign({}, IS.overlayCard, { maxWidth: '900px', maxHeight: '90vh' }),
					onClick: (e) => e.stopPropagation()
				},
					h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '13px', flexWrap: 'wrap' } },
						h('span', { style: { fontWeight: 650, fontSize: '15px' } }, '预览提示词'),
						promptModal.ok && promptModal.mode
							? h('span', { style: S.tag }, promptModal.mode === 'graphic-text' ? '图文' : '纯图') : null,
						promptModal.ok && promptModal.fusion ? h('span', { style: S.tag }, '风格融合') : null,
						promptModal.ok && promptModal.size
							? h('span', { style: Object.assign({}, S.tag, { borderColor: 'currentColor' }) },
								'接口尺寸 ' + promptModal.size) : null,
						h('button', {
							type: 'button', style: Object.assign({}, S.mini, { marginLeft: 'auto' }),
							onClick: () => setPromptModal(null)
						}, '✕ 关闭')),
					promptModal.ok
						? h('div', null,
							promptBlock('实发提示词（真正发给模型的这一版）',
								promptModal.sendZh || promptModal.promptZh,
								promptModal.refPath ? '已附上编号参考图：' + promptModal.refPath : null),
							promptModal.promptZh && promptModal.sendZh && promptModal.promptZh !== promptModal.sendZh
								? promptBlock('可复制版（给人用的，不含参考图约束）', promptModal.promptZh,
									'图文模式下技能规定：可复制版不放隔离块、实发版才放 —— 两版都给，免得以为漏了。')
								: null,
							promptBlock('英文版', promptModal.promptEn),
							promptModal.decision
								? h('div', { style: Object.assign({}, IS.meta, { marginTop: '2px' }) },
									'能力判定：' + (decisionText(promptModal.decision) ||
										promptModal.decision.activation_source || '—'))
								: null)
						: h('div', null,
							h('div', { style: { color: '#b42318', fontSize: '13.5px', fontWeight: 650, marginBottom: '7px' } }, '组词失败'),
							h('div', { style: { fontSize: '13px', lineHeight: '1.7', marginBottom: '10px' } }, promptModal.error),
							promptModal.usage
								? h('details', { style: { fontSize: '12px' } },
									h('summary', { style: { cursor: 'pointer', color: 'var(--dsw-alias-label-secondary)' } }, '展开参数用法（诊断用）'),
									h('pre', {
										style: {
											margin: '7px 0 0', padding: '9px 11px', borderRadius: '8px', fontSize: '11.5px',
											whiteSpace: 'pre-wrap', maxHeight: '26vh', overflowY: 'auto',
											background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 5%, transparent)'
										}
									}, promptModal.usage))
								: null,
							h('p', { style: Object.assign({}, IS.meta, { marginTop: '10px' }) },
								'常见原因：必填没填（画面主题 / 风格 / 场景风格）、图型编号不存在、或该风格没有样图。')))
				) : null,
			// 分镜查看器：一次创作产出的全部图在**同一个界面**里看完（不拆成 N 个独立资产）
				panelView ? h('div', { style: IS.overlay, onClick: () => setPanelView(null) },
					h('div', { style: IS.overlayCard, onClick: (e) => e.stopPropagation() },
						h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '14px' } },
							h('span', { style: { fontWeight: 650, fontSize: '15px' } },
								'漫画分镜（' + panelView.items.length + ' 张）'),
							h('span', { style: S.tag }, '漫画流 #' + panelView.id),
							panelView.meta && panelView.meta.style_id
								? h('span', { style: Object.assign({}, S.tag, { borderColor: 'currentColor' }) }, panelView.meta.style_id)
								: null,
							h('button', {
								type: 'button', style: Object.assign({}, S.mini, { marginLeft: 'auto' }),
								onClick: () => setPanelView(null)
							}, '✕ 关闭')),
						panelView.items.map ? h('div', {
							style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(215px, 1fr))', gap: '13px' }
						}, panelView.items.map((a) => h('div', { key: a.id },
							h('div', { style: { position: 'relative' } },
								h('img', {
									style: Object.assign({}, IS.thumb, { cursor: 'zoom-in' }),
									src: '/api/workbench/image-asset?p=' + encodeURIComponent(a.rel_path) + '&from=workspace',
									loading: 'lazy', alt: 'panel-' + a.panel_index,
									onClick: () => openLightbox(
										'/api/workbench/image-asset?p=' + encodeURIComponent(a.rel_path) + '&from=workspace',
										'漫画流 #' + panelView.id + ' · 第 ' + (a.panel_index || '?') + ' 镜',
										(a.width ? a.width + '×' + a.height + ' · ' : '') + '点击看大图')
								}),
								h('span', { style: IS.badgeOn }, '第 ' + (a.panel_index || '?') + ' 镜')),
							h('div', { style: Object.assign({}, IS.row, { marginTop: '6px' }) },
								h('a', {
									style: S.mini, href: '/api/workbench/image-asset?p=' + encodeURIComponent(a.rel_path) + '&from=workspace',
									download: 'job' + a.job_id + '.png', target: '_blank', rel: 'noreferrer'
								}, '下载'),
								h('button', {
									type: 'button', style: S.mini,
									onClick: () => { setSaveTarget(a); setSaveName(''); setSaveCat('characters') }
								}, '存入资产库'))))) : null)) : null,
				assetDetail ? h('div', {
					style: {
						position: 'fixed', inset: 0, zIndex: 61, background: 'rgba(0,0,0,0.55)',
						display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '24px'
					},
					onClick: () => setAssetDetail(null)
				},
					h('div', {
						style: {
							background: 'var(--dsw-alias-bg-primary, #fff)',
							color: 'var(--dsw-alias-label-primary)',
							borderRadius: '12px', padding: '20px 22px',
							maxWidth: '580px', width: '100%', maxHeight: '82vh', overflowY: 'auto',
							boxShadow: '0 20px 60px rgba(0,0,0,0.35)'
						},
						// 点内容区不关，点遮罩才关 —— 否则想选中文字就关了
						onClick: (e) => e.stopPropagation()
					},
						h('div', { style: { fontSize: '16px', fontWeight: 700 } },
							assetDetail.name || assetDetail.id),
						h('div', { style: Object.assign({}, IS.meta, { marginTop: '3px' }) },
							assetDetail.id + (assetDetail.role ? ' · ' + assetDetail.role : '')),
						(assetDetail.tags || []).length
							? h('div', { style: Object.assign({}, IS.row, { marginTop: '9px' }) },
								assetDetail.tags.map((t, i) => h('span', { key: 'dt' + i, style: S.tag }, t)))
							: null,
						assetDetail.desc
							? h('p', { style: { margin: '14px 0 0', fontSize: '13.5px', lineHeight: 1.9 } },
								assetDetail.desc)
							: null,
						(assetDetail.facts || []).length
							? h('div', { style: { marginTop: '14px', borderTop: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)', paddingTop: '12px' } },
								(assetDetail.facts || []).map((f, i) => h('div', {
									key: 'f' + i,
									style: { display: 'flex', gap: '10px', padding: '4px 0', fontSize: '12.5px', lineHeight: 1.75 }
								},
									h('span', { style: { flex: '0 0 64px', color: 'var(--dsw-alias-label-secondary)' } }, f[0]),
									h('span', { style: { flex: '1 1 auto' } }, f[1]))))
							: null,
						h('div', { style: { marginTop: '18px', textAlign: 'right' } },
							h('button', {
								type: 'button', style: S.mini,
								onClick: () => setAssetDetail(null)
							}, '关闭'))))
					: null,
				lightbox ? h('div', {
					style: {
						position: 'fixed', inset: 0, zIndex: 60, background: 'rgba(0,0,0,0.82)',
						display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
						padding: '24px', cursor: 'zoom-out'
					},
					onClick: closeLightbox
				},
					h('img', {
						style: {
							maxWidth: '96vw', maxHeight: '84vh', objectFit: 'contain',
							borderRadius: '8px', boxShadow: '0 20px 60px rgba(0,0,0,0.5)'
						},
						src: lightbox.src, alt: lightbox.title || 'preview'
					}),
					h('div', { style: { marginTop: '12px', color: '#fff', fontSize: '12.5px', textAlign: 'center' } },
						lightbox.title ? h('div', { style: { fontWeight: 650 } }, lightbox.title) : null,
						lightbox.sub ? h('div', { style: { opacity: 0.75, marginTop: '3px' } }, lightbox.sub) : null,
						h('div', { style: { opacity: 0.5, marginTop: '7px' } }, '点击任意处或按 Esc 关闭'))) : null,
				picker ? (function () {
					let src, title, slot, kind
					if (picker === 'style') {
						src = catalog.styles || []; title = '选风格'; slot = 'style'; kind = 'style'
					} else if (picker === 'layout') {
						src = catalog.layouts || []; title = '选图型'; slot = 'layout'; kind = 'layout'
					} else if (picker === 'color') {
						src = catalog.colors || []; title = '选主题色'; slot = 'color'; kind = 'color'
					} else if (picker === 'scene') {
						// 场景风格：可以挑编号（按生图方式完整展开），也可以直接写名称（原样写入）
						src = catalog.styles || []; title = '选场景风格'; slot = 'scene'; kind = 'style'
					} else {
						// 资产要按 角色 / 道具 / 场景 分组，所以得把分类打在每个条目上
						const cs = (assetLib && assetLib.categories) || {}
						src = ASSET_CATS.reduce((acc, k) => acc.concat(
							((cs[k] && cs[k].items) || []).map((x) => Object.assign({}, x, {
								groupKey: k, group: ASSET_LABEL[k]
							}))), [])
						title = '添加自建资产垫图'; slot = null; kind = 'asset'
					}
					const groups = groupOptions(src)
					const vis = filterItems(src, kind, pickQ, pickGroup)
					return h('div', { style: S.drawer },
						h('button', { type: 'button', style: S.close, onClick: closePicker }, '✕'),
						h('div', { style: S.drawerHead },
							h('h2', { style: { margin: 0, fontSize: '15px' } }, title),
							h('p', { style: S.sub }, src.length + ' 个可选' +
								(slot === 'scene' ? '（挑编号，或直接在下面写名称）'
									: slot ? '（点击即选，再点取消）' : '（可多选，点击切换）')),
							picker === 'scene'
								? h('div', { style: { marginTop: '8px' } },
									h('div', { style: IS.rowWrap },
										h('input', {
											style: Object.assign({}, S.search, { marginTop: 0, maxWidth: '260px' }),
											value: sceneName,
											placeholder: '直接写名称，如：写实 / 电影感实拍摄影',
											onChange: (e) => setSceneName(e.target.value)
										}),
										h('button', {
											type: 'button', style: S.btn,
											onClick: () => {
												const v = sceneName.trim()
												if (!v) { flash('先写一个风格名称'); return }
												setSceneStyle(v); setSceneName(''); closePicker()
											}
										}, '用这个名字'),
										['写实', '电影感实拍摄影', '水墨工笔', '复古美漫'].map((n) => h('button', {
											key: n, type: 'button', style: S.mini,
											onClick: () => { setSceneStyle(n); setSceneName(''); closePicker() }
										}, n))),
									h('p', { style: Object.assign({}, IS.meta, { marginTop: '6px' }) },
										'名称按技能规范**原样输出、严禁扩写**；只有填编号才会展开成完整生图特征。'))
								: null,
							h('input', {
								style: Object.assign({}, S.search, { marginTop: '8px' }),
								value: pickQ,
								placeholder: picker === 'style'
									? '按编号搜（257 / #18 / FA-018）或名称、作者…'
									: '搜索编号 / 名称 / 关键词…',
								onChange: (e) => setPickQ(e.target.value)
							}),
							h('div', { style: Object.assign({}, IS.subTabs, { marginTop: '8px' }) },
								h('button', {
									type: 'button', style: Object.assign({}, IS.pill, pickGroup === '' ? IS.pillOn : null),
									onClick: () => setPickGroup('')
								}, '全部 ' + src.length),
								groups.map((x) => h('button', {
									key: x.k, type: 'button',
									style: Object.assign({}, IS.pill, pickGroup === x.k ? IS.pillOn : null),
									onClick: () => setPickGroup(pickGroup === x.k ? '' : x.k)
								}, x.label + ' ' + src.filter((it) => it.groupKey === x.k).length)))),
						h('div', { style: S.drawerBody },
							vis.length === 0
								? h('div', { style: S.empty }, '没有匹配的条目')
								: h('div', { style: Object.assign({}, IS.grid, { marginTop: 0 }) },
									vis.map((it) => {
										const on = slot === 'scene'
											? sceneStyle === it.id
											: (slot
												? !!(sel[slot] && sel[slot].id === it.id)
												: assetRefs.some((x) => x.id === it.id))
										return h('button', {
											key: it.id, type: 'button',
											style: Object.assign({}, IS.card, on ? IS.cardOn : null),
											onClick: () => {
												if (slot === 'scene') { setSceneStyle(it.id); closePicker() }
												else if (slot) pick(it, slot)
												else useAsset(it)
											}
										},
											it.img
												? h('img', { style: IS.thumb, src: imgUrl(it), loading: 'lazy', alt: it.id })
												: h('div', { style: Object.assign({}, IS.thumb, { display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' }) }, '无图'),
											h('div', { style: IS.name }, it.name || it.id),
											h('div', { style: IS.meta }, (it.legacy ? '#' + it.legacy + ' ' : '') + it.id))
									}))))
				})() : null,
				// 生成物归档到资产库：选库 + 起名，保存后即可作为垫图引用
				saveTarget ? h('div', { style: S.drawer },
					h('button', { type: 'button', style: S.close, onClick: () => setSaveTarget(null) }, '✕'),
					h('div', { style: S.drawerHead },
						h('div', { style: IS.idBadge }, '存入资产库'),
						h('h2', { style: { margin: '4px 0 0', fontSize: '15px' } }, '把这张图收进角色 / 道具 / 场景库')),
					h('div', { style: S.drawerBody },
						h('img', {
							style: { width: '100%', borderRadius: '10px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)' },
							src: '/api/workbench/image-asset?p=' + encodeURIComponent(saveTarget.rel_path) + '&from=workspace',
							alt: 'save-target'
						}),
						// 就卡在这里的时候，把「怎么解决」直接放在眼前，而不是让人去别处找入口
						!libReady ? mountPanel() : null,
						h('label', { style: IS.field },
							h('span', { style: IS.label }, '存到哪个库'),
							h('select', {
								style: IS.select, value: saveCat,
								onChange: (e) => setSaveCat(e.target.value)
							}, ASSET_CATS.map((k) => h('option', { key: k, value: k }, ASSET_LABEL[k])))),
						h('label', { style: IS.field },
							h('span', { style: IS.label }, '资产名称'),
							h('input', {
								style: S.search, value: saveName, placeholder: '例如：黑猫侍者',
								onChange: (e) => setSaveName(e.target.value)
							})),
						h('div', { style: IS.meta },
							'保存后会转成 webp 写进外部图库目录、同步镜像并刷新索引。' +
							'之后在「' + ASSET_MOD + '」里就能选它作为垫图，出图时保持主体形象一致。'),
						assetErr ? h('div', { style: S.err }, assetErr) : null,
						h('button', {
							type: 'button',
							style: Object.assign({}, IS.primary, assetBusy ? IS.primaryOff : null),
							onClick: saveToLibrary
						}, assetBusy ? '保存中…' : '确认存入'))
				) : null,
				toast ? h('div', { style: S.toast }, toast) : null
					))    // 收 h('div', {style: S.page})
				)         // 收 h('div', {flexDirection:'column'})
		}

		// 卡片详情抽屉。
		//
		// 图型（图型库）除大图外还要给出**完整生成方法**：
		//   图型原文（中/英，逐字进提示词）+ 固定图文后缀（EC-* 不加）+ 拼装顺序。
		// 这几段必须**与实际发出去的内容一致**，否则"展示的方法"就是假的 ——
		// 所以原文与后缀都由 image-gen.py 提供（界面不自己拼），生成器也用同一份常量。
		function ImageDrawer(props) {
			const it = props.item
			const isPrompt = it.kind === 'prompt'
			const isLayout = !isPrompt && it.kind === 'layout'
			const doc = isLayout ? props.layoutDoc : null
			const zh = isPrompt ? it.promptZh
				: isLayout ? ((doc && doc.zh) || '')
					: (it.kind === 'style'
						? ('风格名称：' + it.name + '。参考作者/风格名称：' + it.author + '。核心风格特征：' + (it.traits || ''))
						: (it.promptZh || it.name || ''))
			const en = isPrompt ? it.promptEn : isLayout ? ((doc && doc.en) || '') : (it.nameEn || '')
			const suffix = (doc && doc.suffixZh) || ''
			const isEc = !!(doc && doc.isEcommerce)
			const zhTitle = isLayout ? '图型原文 · 中文（逐字进提示词）' : '中文提示词'
			const enTitle = isLayout ? '图型原文 · English' : 'English prompt'
			// 资产（角色/道具/场景）：没有提示词可展示，重点是「它是什么」和「拿它出图」。
			// 这一条与风格/图型的抽屉语义不同，别硬套同一套字段。
			const isAsset = !isPrompt && (it.kind === 'asset' || it.kind === 'character')

			const block = (title, body, copyText) => h('div', { style: S.block },
				h('div', { style: S.blockTitle }, title),
				h('div', { style: S.doc }, body),
				copyText ? h('button', { type: 'button', style: S.btn, onClick: () => props.onCopy(copyText) }, '复制') : null)

			return h('div', { style: S.drawer },
				h('button', { type: 'button', style: S.close, onClick: props.onClose }, '✕'),
				h('div', { style: S.drawerHead },
					h('div', { style: IS.idBadge },
						isPrompt ? '提示词预览'
							: (it.legacy ? '#' + it.legacy + ' · ' + it.id : it.id)),
					h('h2', { style: { margin: '4px 0 0', fontSize: '15px' } }, isPrompt ? '组词结果' : (it.name || it.id)),
					!isPrompt && it.author ? h('p', { style: S.sub }, '参考作者/风格名称：' + it.author) : null,
					isPrompt && it.refPath ? h('p', { style: S.sub }, '参考图：' + it.refPath) : null,
					isPrompt && it.mode ? h('p', { style: S.sub },
						'模式：' + (it.mode === 'graphic-text' ? '图文' : '纯图')) : null,
					isPrompt && it.fusion ? h('p', { style: S.sub },
						'风格融合：角色 × 场景 · 共存规范已按技能原文逐字附加') : null,
					isAsset ? h('p', { style: S.sub }, it.isCustom ? '自建资产' : '官方预置资产') : null,
					isLayout && doc && doc.exists
						? h('p', { style: S.sub }, '提示词文件：' + doc.file + '（' + doc.bytes + ' B）') : null
				),
				h('div', { style: S.drawerBody },
					!isPrompt && it.img ? h('img', {
						style: { width: '100%', borderRadius: '10px', border: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 20%, transparent)' },
						src: props.imgUrl(it), alt: it.id
					}) : null,

					isLayout && !doc ? h('div', { style: S.empty }, '正在读取图型原文…') : null,
					isLayout && doc && !doc.ok ? h('div', { style: S.err }, '读不到图型原文：' + (doc.error || '')) : null,

					!isPrompt && !isLayout && !isAsset && it.traits ? block('核心风格特征', it.traits, null) : null,
					isAsset ? h('div', { style: S.block },
						h('div', { style: S.blockTitle }, '资产信息'),
						h('div', { style: S.doc },
							'编号：' + it.id + '\n' +
							(it.nameEn && it.nameEn !== it.name ? '英文名：' + it.nameEn + '\n' : '') +
							((it.tags || []).length ? '标签：' + it.tags.join(' / ') + '\n' : '') +
							(it.createdAt ? '入库：' + it.createdAt + '\n' : '') +
							(it.layout ? '关联图型：' + it.layout : '')),
						h('div', { style: IS.meta },
							'出图时作为垫图使用：只约束主体形象（外形/比例/配色），画风仍由选中的风格决定。')) : null,
					isAsset ? null : block(zhTitle, zh || '（空）', zh),
					!isAsset && en ? block(enTitle, en, en) : null,
					// 图文模式下可复制提示词不含参考图约束，但实发的那份要含 —— 两者都给人看
					isPrompt && it.sendZh && it.sendZh !== zh
						? block('实际发给模型的提示词（多出参考图 / 资产约束）', it.sendZh, it.sendZh) : null,
					isPrompt && it.decision
						? h('div', { style: S.block },
							h('div', { style: S.blockTitle }, '能力判定（来自技能的 model_capabilities.json）'),
							h('div', { style: S.doc },
								'激活来源：' + (it.decision.activation_source || '—') + '\n' +
								'name_activation：' + (it.decision.name_activation || '—') + '\n' +
								'traits_activation：' + (it.decision.traits_activation || '—') + '\n' +
								'技能建议垫图：' + (it.decision.use_reference_image ? '是' : '否') +
								(it.decision.note ? '\n' + it.decision.note : ''))) : null,

					isLayout && doc && doc.ok ? block(
						isEc ? '固定图文后缀（本图型不追加）' : '固定图文后缀（逐字追加）',
						isEc ? 'EC-* 电商图型按技能规范不追加通用图文后缀，也不自动拼画风（除非明确指定）。' : suffix,
						isEc ? '' : suffix) : null,

					isLayout && doc && doc.ok ? h('div', { style: S.block },
						h('div', { style: S.blockTitle }, '完整生成方法（拼装顺序）'),
						h('div', { style: S.doc },
							'① 风格（风格库选定）：风格名称 + 参考作者 + 核心风格特征\n' +
							'② 主题（生成页输入）\n' +
							'③ 图型原文（上面那段，逐字）\n' +
							(isEc ? '④ ——（EC-* 按规范跳过图文后缀）\n' : '④ 固定图文后缀（上面那段，逐字）\n') +
							'⑤ 参考图使用约束（勾选垫图时追加）'),
						h('div', { style: Object.assign({}, IS.meta, { marginTop: '6px' }) },
							'按 ①→⑤ 拼接；生成页的「预览提示词」就是按这个顺序拼出来的。'),
						zh ? h('button', {
							type: 'button', style: S.btn,
							onClick: () => props.onCopy(zh + (isEc ? '' : suffix))
						}, '复制「图型原文 + 图文后缀」') : null) : null,

					isLayout && doc && doc.ok
						? (props.hasStyle && props.hasTheme
							? h('button', {
								type: 'button', style: S.btn,
								onClick: () => props.onPreview(it)
							}, '按当前组合预览完整提示词')
							: h('div', { style: IS.meta },
								'想看到最终的完整提示词？先到风格库选一个风格、在生成页填上主题，再回到这里点预览。'))
						: null,

					isAsset ? h('button', {
						type: 'button', style: IS.primary,
						onClick: () => { props.onUseAsset(it); props.onClose() }
					}, '以此出图（作为垫图）') : null,

					(!isPrompt && !isAsset) ? h('button', {
						type: 'button', style: IS.primary,
						onClick: () => { props.onPick(it, it.kind === 'layout' ? 'layout' : it.kind === 'color' ? 'color' : 'style'); props.onGenerate() }
					}, it.kind === 'layout' ? '选为图型并去生成' : it.kind === 'color' ? '选为主题色并去生成' : '选为风格并去生成') : null
				)
			)
		}

		// 三个子工作台共用的外壳：顶部「公众号 / 绘图 / 技能库」切换条。
		// 每个子应用的 main 面板都套这一层，所以不管内部怎么渲染，切换条都在。

		function AppShell(props) {
			const cur = props.currentKey
			// 「设置」不占一个子工作台，而是切换条上的第四个标签。
			// 它不属于 gzh / image / skills 任何一个，所以用单独的状态记住它。
			const [showSettings, setShowSettings] = React.useState(false)
			// 侧边栏的模块选中项**由 AppShell 持有**（2026-11-17 改布局时定的）：
			// 之前它在各工作台内部（AppView / ImageStudio 各自的 mod），
			// 侧边栏在它们外面就够不着了。提升到这里，各工作台改成受控
			// （props.mod / props.onMod），渲染逻辑不动。
			const curApp = APPS.find((a) => a.key === cur) || APPS[0]

			// 曾经（2026-11-17 ~ 11-28）这里有一段「进墨鱼自动收起 DSH 侧边栏、
			// 离开再展开」的逻辑，2026-11-28 按用户要求删除。
			//
			// 删除原因：创作是丢给 Agent 会话去跑的，收起侧边栏之后
			// **看不见会话在不在跑、有没有输出**，每次都要手动展开才能确认，
			// 反而增加了操作。侧边栏是「进度可见性」的一部分，不该自动藏起来。
			//
			// 用户要收起时，用宿主自带的侧边栏按钮即可（那是用户自己的决定，
			// 插件不该替他做）。

			// ── 给浮层抽屉量一个「内容区上沿」（2026-11-21 加）──────────────
			// S.drawer 是 fixed 定位，top 只能从视口算。原来靠宿主的
			// --dsh-windows-titlebar-height 让出标题栏，但那是桌面窗口的变量：
			// Web 界面里不存在，回落 0px 后抽屉会盖住宿主的标题栏和关闭键。
			// 这里把本组件外壳的实测 top 写成一个 CSS 变量挂在自己身上，
			// 浮层用 var(--dsh-wb-top, …) 取 —— 桌面/网页两种环境都对，
			// 也不依赖任何宿主私有变量是否存在。
			const shellEl = React.useRef(null)
			// 量的是**内容区**（标签栏下面那一块），不是外壳 ——
			// 标签栏是外壳里的一行，抽屉若以外壳上沿为 top，会把这排标签盖掉。
			const contentEl = React.useRef(null)
			React.useEffect(() => {
				const set = () => {
					const shell = shellEl.current
					if (!shell) return
					// 量内容区；设置页/异常态拿不到就退回外壳，至少不糊住宿主标题栏。
					const el = contentEl.current || shell
					const r = el.getBoundingClientRect()
					const v = Math.max(0, Math.round(r.top)) + 'px'
					if (shell.style.getPropertyValue('--dsh-wb-top') !== v) {
						shell.style.setProperty('--dsh-wb-top', v)
					}
				}
				set()
				window.addEventListener('resize', set)
				return () => window.removeEventListener('resize', set)
				// 只挂一次：这个值只跟「窗口在哪」有关，与面板数据无关。
				// 挂空数组是为了不让它每次渲染都去读一次布局（getBoundingClientRect
				// 会强制同步重排，面板更新频繁时纯属浪费）。
			}, [])

			return h('div', { ref: shellEl, style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 } },
				h('div', { style: S.appTabs },
					APPS.map((a) => h('button', {
						key: 'app-' + a.key, type: 'button',
						style: Object.assign({}, S.appTab,
							(!showSettings && a.key === cur) ? S.appTabOn : null),
						// 内联样式写不了 :hover，用进出事件给未选中项一点颜色反馈。
						// 判定条件要与 onClick 一致：设置遮罩开着时，任何一个标签都不是
						// 「已选中」状态（连当前面板那个也不是，因为它被遮住了），
						// 所以都要给 hover 反馈，否则在设置页上这排标签看着全是死的。
						onMouseEnter: (ev) => {
							if (!showSettings && a.key === cur) return
							ev.currentTarget.style.color = 'var(--dsw-alias-label-primary)'
						},
						onMouseLeave: (ev) => {
							// 遮罩关掉后回到未选中色；遮罩开着就回默认灰
							if (!showSettings && a.key === cur) return
							ev.currentTarget.style.color = 'var(--dsw-alias-label-secondary)'
						},
						onClick: () => {
							// 必须先关设置遮罩，再判「是不是同一个面板」。
							// 顺序反了会有一个死锁：cur 记的是**当前挂载的面板**，
							// 不是「当前显示什么」——打开设置不会换面板，cur 一直是 gzh。
							// 于是从设置页点「公众号」时 a.key === cur 成立，函数在这里
							// 直接 return，setShowSettings(false) 永远执行不到，界面卡死在设置页。
							setShowSettings(false)
							// 同一个面板：遮罩关掉就够了，不必再 selectPanel 一次
							if (a.key === cur) return
							// 切子工作台靠 ctx.layout.selectPanel(id)。
							// layout 是 @deepseek-ai/dsh-client-ui-layout 的服务，
							// 已在 inject 里声明，拿不到说明宿主版本不含这个插件。
							// 这种情况必须**说出来**，否则就是「点了没反应」——
							// 用户会以为是标签坏了，而不是环境缺服务。
							const L = props.ctx && props.ctx.layout
							if (!L || typeof L.selectPanel !== 'function') {
								window.alert(
									'切换不了：当前 DSH 没有提供 layout 服务。\n\n' +
									'它是 @deepseek-ai/dsh-client-ui-layout 提供的面板切换接口。\n' +
									'请确认这个插件已启用，或升级 DSH。')
								return
							}
							try {
								L.selectPanel(a.key)
							} catch (err) {
								window.alert('切换失败：' + String((err && err.message) || err))
							}
						}
					}, a.label)),
					// 设置放在最后一个：它是全局配置，不属于任何一个子工作台
					h('button', {
						key: 'app-settings', type: 'button',
						style: Object.assign({}, S.appTab, showSettings ? S.appTabOn : null),
						onMouseEnter: (ev) => {
							if (showSettings) return
							ev.currentTarget.style.color = 'var(--dsw-alias-label-primary)'
						},
						onMouseLeave: (ev) => {
							if (showSettings) return
							ev.currentTarget.style.color = 'var(--dsw-alias-label-secondary)'
						},
						onClick: () => setShowSettings(true)
					}, '设置'),
					// 右上角：会动的墨鱼 + 工作台名。
					// LOGO 放**文字左边**而不是只放图：光一个图标在标签栏右端太孤立，
					// 配上名字才知道它代表什么（尤其第一次用的人）。
					h('span', {
						style: {
							marginLeft: 'auto', alignSelf: 'center', paddingRight: '18px',
							display: 'inline-flex', alignItems: 'center', gap: '7px',
							fontSize: '12px', color: 'var(--dsw-alias-label-secondary)'
						}
					},
						h(MoyuMascot, { size: 40 }),
						h('span', null, APP_GROUP.label))),
				// 设置面板盖住内容区；关掉（点任一子工作台标签）就回到原来的内容
				showSettings
					? h('div', { style: { flex: '1 1 auto', minHeight: 0, overflow: 'auto' } },
						// ⚠️ **必须包 PanelBoundary**（2026-12-01 修）：
						// 原来这一处直接渲染 SettingsPanel，没被错误边界保护 ——
						// 结果设置页里任何一处渲染异常都让整页白屏，控制台外的用户
						// 连错误信息都看不到，只能来问「又白屏了」。
						// 下面的内容区（L14060 那处）一直是包着的，唯独设置漏了。
						h(PanelBoundary, null,
							h(SettingsPanel, {
								groups: ['gzh', 'image'],
								onSaved: reloadSettings,
								ctx: props.ctx,
								onToast: props.onToast || function () {}
							})))
					// 内容区 = 左侧二级导航 + 右侧页面（2026-11-17 改布局）。
					//
					// 侧边栏渲染成 **render-prop**：模块选中项属于各工作台自己
					// （AppView / ImageStudio 各有一份 mod，改它们要动的代码多得多），
					// 所以由工作台把「侧边栏长什么样」交回来，外壳只负责摆位置。
					// 这样布局在外壳、状态在工作台，两边都不用互相穿透。
					: h('div', { ref: contentEl, style: { flex: '1 1 auto', minHeight: 0, minWidth: 0, display: 'flex' } },
						typeof props.children === 'function'
							? props.children({ sidebar: renderSideNav })
							: h('div', { style: { flex: '1 1 auto', minWidth: 0, minHeight: 0, overflow: 'auto' } },
								props.children)))
		}

		function makeApp(app, ctx) {
			// 生图工作台自成一体：它不读 topic_jobs/drafts 那套会话数据，
			// 只走 /api/workbench/image-* 那 5 条路由，所以直接返回自己的组件。
			if (app.key === 'image') {
				// 把模块清单传进去，界面里就不必再硬编码一遍 tab 顺序
				return function ImageStudioView() {
					// 包一层错误边界：渲染抛异常时不要再以"白屏"的形式结束
					// 用 render-prop 把侧边栏渲染器交给 ImageStudio：
					// 布局（左侧 176px 导航）由 shell 统一，模块状态仍归 ImageStudio。
					return h(AppShell, { currentKey: app.key, ctx: ctx },
						({ sidebar }) => h(PanelBoundary, null,
							h(ImageStudio, { modules: app.modules, sidebar })))
				}
			}
			// 顶层「技能库」是插件级入口，不绑定会话数据，也不加载 SQLite——
			// 它只读构建时扫出来的技能注册表。
			if (app.kind === 'registry') {
				return function RegistryView() {
					return h(AppShell, { currentKey: app.key, ctx: ctx },
						h('div', { style: S.page }, h(SkillLibrary)))
				}
			}
			return function AppView(props) {
				// 模块选中项由 AppShell 持有（左侧边栏在那儿），这里接收；
				// 没传就退回本地 state，保证单独渲染这个组件时也不会白屏。
				const [modLocal, setModLocal] = React.useState(app.modules[0])
				const mod = (props && props.mod !== undefined) ? props.mod : modLocal
				const setMod = (m) => setModLocal(m)
				// 二级菜单里当前展开着的那一组（label）。空 = 都收起。
				// 用 state 而不是纯 CSS :hover —— 收起时子项还要能点，
				// 纯 hover 一移开鼠标下拉就没了，点不到最后一项。
				const [menuOpen, setMenuOpen] = React.useState('')
				const isGzh = app.key === 'gzh'
				const [topics, setTopics] = React.useState([])
				const [jobs, setJobs] = React.useState([])
				const [drafts, setDrafts] = React.useState([])
				const [publishes, setPublishes] = React.useState([])
				const [dbError, setDbError] = React.useState('')
				const [loading, setLoading] = React.useState(isGzh)
				const [pending, setPending] = React.useState({})
				const [selPlan, setSelPlan] = React.useState(null)
				// 灵感笔记 / 对标账号（2026-11-21 加）
				const [inspirations, setInspirations] = React.useState([])
				// 从爆文库点【记下灵感】时的弹窗数据：{row, platform}
				const [inspireBox, setInspireBox] = React.useState(null)
				// 灵感笔记点【生成选题】时的配置弹窗行（复用 EnqueueDialog）
				const [inspireJobRow, setInspireJobRow] = React.useState(null)
				// 对标账号点【二创选题】时的配置弹窗行（同样复用 EnqueueDialog）
				const [remixJobRow, setRemixJobRow] = React.useState(null)
				const [benchAccounts, setBenchAccounts] = React.useState([])
				const [benchArticles, setBenchArticles] = React.useState([])
			const [selDraft, setSelDraft] = React.useState(null)
			const [selPublish, setSelPublish] = React.useState(null)
			const [preview, setPreview] = React.useState(null)

			// 投递目标不再在这里探测。
			//
			// 老代码在这里维护一份 targetSession state 想「让用户看见指令会投给谁」，
			// 但它算出来的结果从来没渲染到任何地方（接给 HotRankLibrary 的两个 prop
			// 那个组件根本没读），是纯粹的死代码。
			// 现在「实际会投给谁」在设置面板那一行里显示，那里是用户配置的地方，
			// 看得见才有意义。

			// 启动时把设置读进 WORKBENCH_SETTINGS。
			// 以前 reloadSettings 只在「设置页保存后」被调用，
			// 首次进来 WORKBENCH_SETTINGS 是空对象，cfgBool 永远返回默认值——
			// 也就是说「骨架要人工确认」这个开关在第一次保存设置前根本不起作用。
			React.useEffect(() => { reloadSettings() }, [])

			// 手动改投递目标的那条 localStorage 路径已移除（2026-11-17）。
			// 现在只有「设置面板里配的会话」一个来源，配了就用配的、没配就用最近活跃，
			// 单一来源才不会出现「界面上选了一个、实际投给另一个」。

			// 封面放大预览：{ src, title, sub }
			const [coverBox, setCoverBox] = React.useState(null)
			// 发布选号弹窗（2026-11-20 加）
			// 值形如 { draft, accounts, mode }；null = 不显示
			const [publishBox, setPublishBox] = React.useState(null)
			// 排版面板（2026-12-09 加）：存当前要排版的那篇。
			// 和 publishBox 一样由 AppView 持有状态、交给 DraftLibrary 渲染 ——
			// 点击与弹窗必须在同一个作用域，否则会「点了没反应」。
			const [typesetBox, setTypesetBox] = React.useState(null)
			// 上次投递选的公众号槽位。配了两个号时，第二次投递不用再选一遍。
			// 放在模块级而不是 state：它不影响渲染，只在下一次开弹窗时读一次。
			//
			// ⚠️ 这个 let 不能少（2026-11-21 踩过）：上一版只写了赋值、忘了声明，
			// 于是点【入草稿箱】时抛 ReferenceError，onClick 一开头就中断，
			// 表现是「点了完全没反应」，界面上连报错都看不到。
			let publishLastSlot = 0
			React.useEffect(() => {
				if (!coverBox) return undefined
				const onKey = (e) => { if (e.key === 'Escape') setCoverBox(null) }
				window.addEventListener('keydown', onKey)
				return () => window.removeEventListener('keydown', onKey)
			}, [coverBox])
				const [dialogRow, setDialogRow] = React.useState(null)
					// 创作配置抽屉：null = 关闭；对象 = 打开（带 preset）。
				// 与 dialogRow 分开是因为两者可以同时存在（入队弹窗上叠配置抽屉），
				// 合用一个 state 会互相清掉。
				const [draftCfg, setDraftCfg] = React.useState(null)
				// 创作台的输入：选题带进来的预设。
				// 与 draftCfg 分开：draftCfg 给弹窗用，composePreset 给常驻页面用。
				const [composePreset, setComposePreset] = React.useState(null)
				const [toast, setToast] = React.useState('')

				const flash = (msg) => { setToast(msg); window.setTimeout(() => setToast(''), 2600) }

				// 「生成今日选题」：投递每日批量指令给 Agent。
				// ⚠️ 必须定义在这里（AppView 内部）：它要用 ctx.remote 和 flash，
				// 而这两个都是本作用域的东西。放到模块级会 ReferenceError，
				// 表现为「点了完全没反应」（catch 把错吞了，连提示都弹不出来）。
				const generateDailyTopics = async () => {
					const d = new Date()
					const pad = (n) => String(n).padStart(2, '0')
					const dateStr = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
					// 订阅赛道 / 取几条 从设置里读（见 init-settings.py 的 autoTopic*）。
					// 每次都现读：用户可能刚在设置页改完就回来点，缓存的旧值会让他以为没生效。
					let tracks = ''
					let wantCount = 1
					try {
						const r = await apiGet('/api/workbench/settings')
						const m = {}
						;((r && r.settings) || []).forEach((it) => { m[it.key] = it.value })
						tracks = String(m.topicTracks || '')
						const n = parseInt(m.autoTopicCount, 10)
						if (n > 0) wantCount = Math.min(10, n)
					} catch (e) { /* 读不到就用默认：不筛赛道、取 1 条 */ }
					if (!ctx || !ctx.remote || !ctx.remote.session) {
						flash('会话不可用：刷新页面后再试')
						return
					}
					flash(tracks
						? ('正在投递指令（赛道：' + tracks + '）…')
						: '正在投递指令…')
					try {
						await triggerAgent(ctx.remote, flash,
							dailyTopicPrompt(dateStr, tracks, wantCount))
						flash('已投递今日选题生成指令（' + wantCount + ' 条素材 × 2 方向'
							+ (tracks ? '，赛道：' + tracks : '') + '）')
					} catch (err) {
						const msg = String((err && err.message) || err)
						flash(msg.startsWith('COOLDOWN')
							? ('会话正在跑，' + (msg.split(':')[1] || '稍') + ' 秒后再点')
							: '投递失败：' + msg)
					}
				}

				const reloadTopics = React.useCallback(async () => {
					if (!isGzh) return
					try {
						const data = await apiGet('/api/workbench/topics')
						setTopics(data.topics || [])
						setDbError('')
					} catch (err) {
						setDbError(String((err && err.message) || err))
					} finally {
						setLoading(false)
					}
				}, [isGzh])

				const reloadJobs = React.useCallback(async () => {
					if (!isGzh) return
					try {
						const data = await apiGet('/api/workbench/jobs')
						setJobs(data.jobs || [])
						setDbError('')
					} catch (err) {
						setDbError(String((err && err.message) || err))
					}
				}, [isGzh])

				React.useEffect(() => { reloadTopics(); reloadJobs() }, [reloadTopics, reloadJobs])

				const reloadDrafts = React.useCallback(async () => {
					if (!isGzh) return
					try {
						const data = await apiGet('/api/workbench/drafts')
						setDrafts(data.drafts || [])
						setDbError('')
					} catch (err) {
						setDbError(String((err && err.message) || err))
					}
				}, [isGzh])

				React.useEffect(() => { reloadDrafts() }, [reloadDrafts])

				// ── 灵感笔记 / 对标账号的数据加载（2026-11-21 加）──
				// 按需加载：只有切到这两个模块才请求，不让首页多背两个接口。
				const reloadInspirations = React.useCallback(async () => {
					if (!isGzh) return
					try {
						const d = await apiGet('/api/workbench/inspirations')
						setInspirations(d.inspirations || [])
					} catch (err) { setDbError(String((err && err.message) || err)) }
				}, [isGzh])

				const reloadBench = React.useCallback(async () => {
					if (!isGzh) return
					try {
						const [a, b] = await Promise.all([
							apiGet('/api/workbench/bench-accounts'),
							apiGet('/api/workbench/bench-articles')
						])
						setBenchAccounts(a.accounts || [])
						setBenchArticles(b.articles || [])
					} catch (err) { setDbError(String((err && err.message) || err)) }
				}, [isGzh])

				React.useEffect(() => {
					if (mod === '灵感笔记') reloadInspirations()
					if (mod === '对标账号') reloadBench()
				}, [mod, reloadInspirations, reloadBench])
				// 灵感笔记慢轮询（2026-11-21 加）：
				// 「生成选题」是把任务投给 Agent，结果由后台进程写库，
				// 前端不主动问就永远不知道好了 —— 原来只在切页面时 reload，
				// 用户投完任务盯着卡片，卡片永远停在「分析中」，以为卡死了。
				// 有 analyzing 记录说明有任务在跑，5 秒问一次；空闲 60 秒，
				// 不空转（每次请求都要起一个 Python 进程）。
				const inspPending = (inspirations || []).some((x) => x.status === 'analyzing')
				React.useEffect(() => {
					if (mod !== '灵感笔记' || !isGzh) return undefined
					const t = window.setInterval(reloadInspirations, inspPending ? 5000 : 60000)
					return () => window.clearInterval(t)
				}, [mod, isGzh, inspPending, reloadInspirations])

				React.useEffect(() => {
					if (!isGzh) return
					if (mod === '发布管理') {
						apiGet('/api/workbench/publishes').then(
							(d) => setPublishes(d.publishes || []),
							(err) => setDbError(String((err && err.message) || err)))
					}
				}, [mod, isGzh])

				// ── 灵感笔记的回调（2026-11-21 加）──────────────────────
				const addInspiration = async (payload) => {
					// 不在这里 flash：调用方（灵感笔记 / 爆文库弹窗）各自知道
					// 这次有没有关联来源，提示文案由它们给。两处都 flash 会互相覆盖，
					// 用户只看到「已记下」，看不出来源到底关联上没有（2026-11-21 踩过）。
					const r = await apiPost('/api/workbench/inspirations', payload)
					if (!r || r.ok === false) throw new Error((r && r.error) || '保存失败')
					await reloadInspirations()
					return r
				}

				const setInspiration = async (it, status) => {
					try {
						await apiPost('/api/workbench/inspirations', { action: 'set', id: it.id, status })
						await reloadInspirations()
					} catch (err) {
						flash('改状态失败：' + String((err && err.message) || err))
					}
				}

				const removeInspiration = async (it) => {
					try {
						await apiPost('/api/workbench/inspirations', { action: 'delete', id: it.id })
						flash('已删除')
						await reloadInspirations()
					} catch (err) {
						flash('删除失败：' + String((err && err.message) || err))
					}
				}

				// 灵感 → 选题：走 topic-pipeline 的分析队列（与「每日热榜→投料」同一条链路），
				// 但把灵感原文作为素材正文带进去，并把灵感标成 analyzing。
				// 灵感 → 生成选题：**先弹配置框**（2026-11-21 改）。
				//
				// 原来点【生成选题】直接入队，跳过了「几个角度 / 切入角度 / 排除什么」
				// 这些参数 —— 与「每日热榜」点【生成选题】的行为不一致，
				// 用户没法控制生成几个方案。现在统一走 EnqueueDialog。
				const makeTopicFromInspiration = (it) => {
					// 把灵感包装成 EnqueueDialog 认识的行结构。
					// platform 用「灵感笔记」而不是公众号/小红书 —— 这是来源标记，
					// Agent 看到它就知道素材是作者自己的念头，不是外部报道。
					setInspireJobRow({
						key: 'insp:' + it.id,
						// title 保留原文前 60 字只用于弹窗标题展示；
						// 真正喂给 Agent 的正文是 summary（全文），
						// 并会被后端当作「个人观点」写进指令。
						title: String(it.text || '').slice(0, 60),
						platform: '灵感笔记',
						hot: '',
						url: it.source ? (it.source.url || '') : '',
						date: String(it.created_at || '').slice(0, 10),
						summary: it.text,
						account: '',
						// 让 EnqueueDialog 的 guessGenre 有个可用输入
						track: it.track || '',
						// 完整来源对象（含 title/url/key/account/date），
						// 弹窗要显示「参考素材是哪篇」，入队时要一路带到后端。
						source: it.source || null,
						_inspirationId: it.id,
						// 标记这是灵感任务，弹窗据此切换文案与预填逻辑
						_kind: 'inspiration'
					})
				}

				// EnqueueDialog 点「确定并生成」后的真正入队动作
				const enqueueInspiration = async (row, preset) => {
					const itId = row._inspirationId
					try {
						setPending((p) => Object.assign({}, p, { draft: true, draftId: 'insp' + itId }))
						const job = await apiPost('/api/workbench/jobs', {
							// title 用灵感原文（不再截 60 字）——
							// 它是这条任务在队列里的名字，截断后看不出在讲什么。
							title: row.summary || row.title,
							platform: '灵感笔记',
							// 补齐来源三件套（2026-11-21 修）：
							// 以前只传 title/platform/track，关联爆文的链接和日期
							// 在入队这一步就丢了，选题落库后 source_url 永远为空。
							url: (row.source && row.source.url) || '',
							date: row.date || '',
							key: row.key || '',
							// 赛道由弹窗里选的 genre 决定（用户可改）
							track: (preset && preset.genre) || row.track || '',
							preset: {
								// 把弹窗里的参数原样带过去，Agent 按这些生成
								count: preset && preset.count,
								angle: preset && preset.angle,
								exclude: preset && preset.exclude,
								viewpoint: preset && preset.viewpoint,
								inspirationId: itId,
								// 灵感没有来源事实，明确告诉 Agent「这是作者念头，不是外部素材」
								kind: 'inspiration',
								text: row.summary || row.title,
								// 关联的爆文作为**参考素材**带下去（取证据用，不是主角）
								source: row.source || null
							},
							note: '来自灵感笔记 #' + itId + (preset && preset.count ? '；预设 ' + preset.count + ' 个角度' : '')
						})
						if (!job || job.ok === false) throw new Error((job && job.error) || '入队失败')
						await apiPost('/api/workbench/inspirations', {
							action: 'set', id: itId, status: 'analyzing', jobId: job.id
						})
						// 投递分析指令（与热榜 enqueue 同一套：合并触发）
						try {
							await triggerAgent(ctx.remote, null, analysisPrompt({
								id: job.id, title: row.title, preset: preset || null
							}))
							flash('已投给 Agent 生成选题（' + ((preset && preset.count) || 3) + ' 个角度），完成后在「选题库」看')
						} catch (terr) {
							const msg = String((terr && terr.message) || terr)
							flash(msg.startsWith('COOLDOWN')
								? '已入队：会话正在跑，这批会一起处理'
								: '已入队，但触发分析失败：' + msg)
						}
						await reloadInspirations()
						setInspireJobRow(null)
					} catch (err) {
						flash('生成选题失败：' + String((err && err.message) || err))
					} finally {
						setPending((p) => { const n = Object.assign({}, p); delete n.draft; delete n.draftId; return n })
					}
				}

				// ── 对标账号的回调（2026-11-21 加）──────────────────────
				// 按账号名去 redfox 搜候选（2026-11-22 加）。
				// 只查不存：返回整份候选清单，存哪一个由人在界面上挑。
				const lookupBenchAccount = (name) => apiPost('/api/workbench/bench-lookup', { name })

				// 按一篇文章链接认账号（2026-11-22 加）。
				// 为什么不能只靠按名字搜：redfox 的 searchUser 是模糊匹配，
				// 名字打不全就认错号。文章链接是硬标识，一条链接只属于一个号。
				// 顺带把这篇正文也拿回来了，保存账号后直接入库，不重复扣积分。
				const lookupBenchAccountByUrl = (url) =>
					apiPost('/api/workbench/bench-account-url', { url })

				const saveBenchAccount = async (form) => {
					const r = await apiPost('/api/workbench/bench-accounts', form)
					if (!r || r.ok === false) throw new Error((r && r.error) || '保存失败')
					flash('账号已保存')
					await reloadBench()
					// 必须把新 id 交回去：按链接认号时要用它把顺带
					// 取回的正文入库，拿不到 id 就只能丢弃那篇正文。
					return r
				}

				const removeBenchAccount = async (acc) => {
					try {
						await apiPost('/api/workbench/bench-accounts', { action: 'delete', id: acc.id })
						flash('账号已删除')
						await reloadBench()
					} catch (err) {
						flash('删除失败：' + String((err && err.message) || err))
					}
				}



				// 二创：拿这篇原文换角度生成选题（不是洗稿，要求换视角重写）。
				//
				// 2026-11-22 改：**先弹配置框**，与「每日热榜」「灵感笔记」完全一致。
				// 原来点【二创选题】直接入队，等于「点一下就跑一次 Agent」——
				// 用户既不知道会出几个方案，也没法说清「想从哪个角度切」。
				// 这与当初把采集改成弹窗是同一个理由：把「看一眼」和「花一次算力」分开。
				const makeRemixTopic = (art) => {
					// 包成 EnqueueDialog 认识的行结构。
					// platform 用「对标二创」——这是来源标记，Agent 看到它就知道
					// 素材是别人已经成稿的文章，任务是在同一批事实上换角度重写。
					const acc = benchAccounts.find((x) => x.id === art.account_id) || {}
					setRemixJobRow({
						key: 'bench:' + art.id,
						// title 只用于弹窗标题与队列名；真正喂给 Agent 的是库里那篇正文
						title: String(art.title || '').slice(0, 60),
						platform: '对标二创',
						hot: '',
						url: art.url || '',
						date: String(art.published_at || '').slice(0, 10),
						// 不设 summary：二创不是「作者自己的念头」，
						// 弹窗据此判定 isInsp 为假，个人观点不会被预填成别人的原文。
						summary: '',
						account: acc.name || '',
						// 对标账号自己选的赛道，作为弹窗里的预填建议
						track: acc.track || '',
						source: null,
						_benchArticleId: art.id,
						// 标记这是二创任务，弹窗据此切换标题、副标题与提示文案
						_kind: 'remix'
					})
				}

				// EnqueueDialog 点「确定并生成」后的真正入队动作
				const enqueueRemix = async (row, preset) => {
					const aid = row._benchArticleId
					try {
						setPending((p) => Object.assign({}, p, { draft: true, draftId: 'remix' + aid }))
						const job = await apiPost('/api/workbench/jobs', {
							title: String(row.title || '').slice(0, 60),
							platform: '对标二创',
							url: row.url || '',
							date: row.date || '',
							// 带 key 才能去重：同一篇重复点，更新预设而不是排两条队
							key: row.key || ('bench:' + aid),
							// 赛道由弹窗里选的 genre 决定（用户可改，改了就以他的为准）
							track: (preset && preset.genre) || row.track || '',
							preset: {
								// 弹窗里的参数原样带过去，Agent 按这些生成
								count: preset && preset.count,
								angle: preset && preset.angle,
								exclude: preset && preset.exclude,
								viewpoint: preset && preset.viewpoint,
								benchArticleId: aid,
								// 二创的溯源在对标文章里，topic-pipeline 靠这个 id 取原文正文
								kind: 'remix',
								sourceTitle: row.title,
								sourceUrl: row.url || ''
							},
							note: '来自对标账号「' + (row.account || '未命名') + '」的文章'
								+ (preset && preset.count ? '；预设 ' + preset.count + ' 个角度' : '')
						})
						if (!job || job.ok === false) throw new Error((job && job.error) || '入队失败')
						await apiPost('/api/workbench/bench-articles', {
							action: 'set', id: aid, status: 'analyzed'
						})
						// 投递分析指令（与热榜、灵感同一套：合并触发）
						try {
							await triggerAgent(ctx.remote, null, analysisPrompt({
								id: job.id, title: row.title, preset: preset || null
							}))
							flash('已投给 Agent 做二创选题（' + ((preset && preset.count) || 3) + ' 个角度），完成后在「选题库」看')
						} catch (terr) {
							const msg = String((terr && terr.message) || terr)
							flash(msg.startsWith('COOLDOWN')
								? '已入队：会话正在跑，这批会一起处理'
								: '已入队，但触发分析失败：' + msg)
						}
						await reloadBench()
						setRemixJobRow(null)
					} catch (err) {
						flash('二创失败：' + String((err && err.message) || err))
					} finally {
						setPending((p) => { const n = Object.assign({}, p); delete n.draft; delete n.draftId; return n })
					}
				}

				// ── 从 redfox 采集文章（2026-11-22 加）──
				// 三步分开：列列表 → 取正文 → 入库。前端逐篇调，进度和失败都落在单篇上。
				// 列表要 account_id（redfox 的微信号），不是本地主键 —— 库里存的
				// account_id 可能还是手填的旧值，那会直接撞 3203，所以错误要原样透出。
				// 时间段要一起带过去：不带就永远只能列全部，而按范围挑样本
				// 才是这个功能的重点（比如只看最近一个月写得好的那几篇）。
				const listBenchArticles = (acc, offset, range) =>
					apiPost('/api/workbench/bench-article-list', {
						account: acc.account_id || '',
						offset: offset || 0,
						limit: 20,
						start: (range && range.start) || '',
						end: (range && range.end) || ''
					})

				const fetchBenchArticle = (uuid) =>
					apiPost('/api/workbench/bench-article', { uuid })

				// 按文章 URL 取正文。一次调用扣一次积分、实测约 10 秒，
				// 所以只在「手上只有这一篇转来的链接」时用，不要拿它循环整号。
				const fetchBenchArticleByUrl = (url) =>
					apiPost('/api/workbench/bench-article-url', { url })

				// 取回来的正文直接进库：add-bench-article 按正文指纹去重，
				// 重复采同一篇只会更新不会新增，所以可以放心重跑。
				const saveBenchArticleBody = async (acc, a) => {
					const r = await apiPost('/api/workbench/bench-articles', {
						accountId: acc.id,
						title: a.title || '（无标题）',
						url: a.url || '',
						publishedAt: String(a.publishedAt || '').trim(),
						body: a.body || '',
						// digest 用接口的 summary？不用 —— 实测「洞见」每篇的 summary
						// 都是账号简介（「不是每一种观点，都可以叫洞见」），不是文章摘要。
						// 与其存一句跟正文无关的广告语，不如空着。
						digest: '',
						// 阅读数：列表接口给的，界面上挑文章时就在看，
						// 不入库的话「已采文章」卡片上永远看不出这篇当初多少阅读。
						// 上游不一定给（同一页里有的有值有的 null），
						// 所以这里原样传，null 就是 null，别填 0。
						readCount: (a.readCount === undefined ? null : a.readCount),
						// 疑似贴图：采集脚本取正文时算好的，这里只搬。
						isImagePost: !!a.isImagePost
					})
					if (!r || r.ok === false) throw new Error((r && r.error) || '入库失败')
					return r
				}

				const viewBenchArticle = async (art) => {
					try {
						const d = await apiGet('/api/workbench/bench-articles?id=' + art.id)
						if (!d || d.ok === false) throw new Error((d && d.error) || '读不到')
						const a = d.article || {}
						setPreview({
							title: a.title || '', file: a.url || '', text: a.body_md || '（没有正文）',
							html: '', kind: 'markdown', sourceFile: '', layoutStale: false,
							loading: false, error: ''
						})
					} catch (err) {
						flash('读不到全文：' + String((err && err.message) || err))
					}
				}

				const removeBenchArticle = async (art) => {
					try {
						await apiPost('/api/workbench/bench-articles', { action: 'delete', id: art.id })
						flash('文章已删除')
						await reloadBench()
					} catch (err) {
						flash('删除失败：' + String((err && err.message) || err))
					}
				}

				// 蒸溜：把这批文章抽成一种写作风格，写进风格库。
				const distillBenchAccount = async (acc) => {
					try {
						setPending((p) => Object.assign({}, p, { draft: true, draftId: 'distill' + acc.id }))
						const all = benchArticles.filter((a) => a.account_id === acc.id)
						// 疑似贴图的排除掉：这类文章文字只是个壳，干货全在图里，
						// 拿它当风格样本会把「几乎没有文字」蒸溜成一种写法。
						// 只排除不删除 —— 卡片上还留着，用户想拆那篇图随时能看。
						const mine = all.filter((a) => !a.isImagePost)
						const skipped = all.length - mine.length
						const ids = mine.map((a) => a.id).join(',')
						const t = [
							'[工作台·蒸溜对标风格]',
							'把账号「' + acc.name + '」（id=' + acc.id + '）的文章蒸溜成一种可复用的写作风格。',
							'',
							'样本：' + mine.length + ' 篇，article id = ' + ids,
							(skipped
								? '（另有 ' + skipped + ' 篇疑似贴图已排除：文字太少、干货在图里，撑不起风格样本。这些**不要**去取正文。）'
								: ''),
							'步骤：',
							'1) 逐篇取正文：python dsh-workbench/tools/wb.py api \'{"op":"get-bench-article","id":N}\'',
							'2) 用 writing-dna-skill 的方法蒸溜：语言习惯、句式节奏、结构套路、选材偏好、',
							'   认知框架、情绪处理、金句形态。只提炼**可复用规则**，不要复述内容。',
							'3) 产出一份完整的风格提示词 Markdown，保存进风格库：',
							'   python dsh-workbench/tools/wb.py api \'{"op":"save-style","name":"' + acc.name + '风格",'
								+ '"kind":"personal","track":"' + (acc.track || '') + '","desc":"蒸溜自 ' + acc.name + ' 的 ' + mine.length + ' 篇",'
								+ '"bodyMd":"<整份风格>","source":{"accountId":' + acc.id + ',"accountName":"' + acc.name + '","articles":' + mine.length + '}}\'',
							'4) 蒸溜完成后把文章标成已蒸溜：',
							'   对每篇调 {"op":"set-bench-article","id":N,"status":"distilled"}',
							'5) 回报：风格名、覆盖了哪几个维度、样本量。',
							'',
							'注意：蒸溜的是**写法**，不是内容。产出里不能出现原文的句子或观点。'
						].join('\n')
						await triggerAgent(ctx.remote, null, t)
						flash('已投给 Agent 蒸溜，完成后在「风格库」看')
					} catch (err) {
						flash('蒸溜失败：' + String((err && err.message) || err))
					} finally {
						setPending((p) => { const n = Object.assign({}, p); delete n.draft; delete n.draftId; return n })
					}
				}

				// 选题库「去创作」→ **只打开创作配置**，不建草稿、不触发写作。
				// 这是本次改造的关键：选题方案只决定「写什么」，「怎么写」要在配置里由人定。
				//
				// ⚠️ 2026-10-26 修：原来读 topic.source_summary —— 那个字段根本不存在，
				// 所以参考素材永远是空的（截图复现）。viewpoint 28/28 也全空。
				// 真正有值的是选题自己蒸馏出来的几段，按有哪段带哪段拼，缺就留空、不编造。
				// 【去创作】：拿一篇已采集的对标文章，**跳过选题**直接开写（2026-11-27）
				//
				// 用户要的是「文章有正文，点一下就带着它进创作台」。
				// 所以这里不走 topic 那一套，直接拼一个创作台 preset：
				//   素材 = 来源 + 防照搬底线 + 原文；主题 = 原文标题；赛道 = 该对标账号的赛道。
				// 观点留空由用户自己写 —— 这正是这种方式的意义（不是让机器替他定调子）。
				const writeFromBench = (art) => {
					const body = String(art.body || '').trim()
					if (!body) { flash('这篇没有正文，换一篇'); return }
					const head = '【对标文章】' + (art.accountName || '未知账号')
						+ (art.publishedAt ? ' · ' + art.publishedAt : '')
						+ (art.url ? '\n原文：' + art.url : '')
						+ '\n标题：' + (art.title || '') + '\n\n'
						+ '【写作底线 · 必读】\n'
						+ '这篇原文只是参考，不是答案。可以同主题、同角度，\n'
						+ '但不得照搬原文的案例、故事、人物、数字、细节、原话 —— 这些必须全部换成你自己的。\n'
						+ '原创度要求 ≥85%：把成稿和原文摆在一起，读者要能一眼看出是两篇不同的文章。\n\n'
						+ '────────── 以下是原文 ──────────\n'
					const acc = benchAccounts.find((x) => x.id === art.accountId) || {}
					setComposePreset({
						theme: art.title || '',
						materials: (head + body).slice(0, 5000),
						requirement: '',          // 观点留给用户写
						genre: acc.track || AUTO_GENRE,
						// 这篇来自哪个对标号，就默认发给同赛道的自己号？不猜。
						// 只把「对标账号的赛道」当 genre 带过来，发布账号留空由用户选 ——
						// 对标号和自己的号没有对应关系，猜错会让配图用错角色。
						accountSlot: '',
						config: {}
					})
					setMod('创作台')
					flash('已带原文进创作台，请写下你自己的观点再开始')
				}

				const openConfig = (topic) => {
					const dg = parseJson(topic.digests_json, [])
					const facts = parseJson(topic.material_facts, [])
					const missing = parseJson(topic.material_missing, [])
					const parts = []

					// ── 素材事实放最前：这是写作唯一的事实来源，比摘要重要得多 ──
					// 2026-11-08 修：以前只拼摘要+角度+钩子，新流程拆出的 material_facts
					// 一条都没传，Agent 拿不到具体数字只能靠猜，于是编造。
					if (facts.length) {
						parts.push('【素材事实】（逐条列出，写作时只能用这些，不许新增数字）\n' +
							facts.map((f) => '- ' + f).join('\n'))
					}
					if (missing.length) {
						// 2026-11-10：缺口加使用规则。
						// 原来只说「避开或明说」，结果被写成了文章主体（立冬那篇占 40%）。
						parts.push('【素材缺口】（报道没给的信息）\n' +
							missing.map((f) => '- ' + f).join('\n') +
							'\n\n**使用规则（硬性）**：\n' +
							'· 只能半句带过，如「报道里没提」「这一条没有公开说明」\n' +
							'· 不得单独成节，不得单独成段\n' +
							'· 缺口相关内容总量 ≤ 全文 15%\n' +
							'· 缺口是用来守住事实边界的，不是用来撑篇幅的')
					}

					if (topic.source_title) parts.push('【来源】' + topic.source_title)
					if (dg.length) parts.push('【摘要】' + dg[0])

					// ── 新流程字段：命题 / 方向 / 读者三问 ──
					if (topic.public_theme) parts.push('【公共命题】' + topic.public_theme)
					if (topic.direction || topic.topic_role) parts.push('【选题方向】' + (topic.direction || topic.topic_role))
					if (topic.reader_why_click) parts.push('【读者为什么点】' + topic.reader_why_click)
					if (topic.reader_what_get) parts.push('【读完得到什么】' + topic.reader_what_get)
					if (topic.reader_why_share) parts.push('【为什么会转发】' + topic.reader_why_share)

					// ── 旧字段兜底（老选题没有新字段时才显示）──
					if (!topic.public_theme && topic.angle) parts.push('【切入角度】' + topic.angle)
					if (!topic.reader_why_click && topic.hook) parts.push('【钩子】' + topic.hook)
					if (!topic.reader_what_get && topic.payoff) parts.push('【读者收获】' + topic.payoff)
					// persona 与 reader_why_click 相同就不重复输出：
					// 新流程入库时 persona 复用了 reader_why_click 的值，
					// 两条并排出现读起来像啰嗦，也白占 token。
					if (topic.persona && topic.persona !== topic.reader_why_click) {
						parts.push('【目标读者】' + topic.persona)
					}

					// 2026-11-13：从「开弹窗」改成「切到创作台」。
					// 弹窗填完就关，写出来的东西要回列表再点开看；
					// 创作台是常驻页，左边配置右边预览，改字不用来回切。
					setComposePreset({
						topicId: topic.id,
						title: topic.best_title || topic.title || '',
						theme: topic.best_title || topic.title || '',
						materials: parts.join('\n\n'),
						requirement: topic.angle || '',
						thesis: topic.viewpoint || '',
						// 切入角度独立取值，不再用 public_theme 顶替
						angle: topic.angle || '',
						// 带上赛道与技能，创作台要回显
						genre: topic.track || '',
						// 选题本身不带账号归属（选题库里只有赛道），留空由用户在创作台选。
						// 不按赛道猜 —— 两个号订同一赛道时猜不准。
						accountSlot: '',
						skill: initialWritingSkill(topic.skill, topic.track),
						// 结构类型带进配置，写作时 structureRulesText 会把它标成「本篇选它」
						config: {
							structureType: topic.structure_type || '', articleForm: topic.article_form || '',
							formReason: topic.form_reason || '', direction: topic.direction || topic.topic_role || '',
							readerPromise: topic.reader_what_get || '', words: topic.word_count || undefined, titleSource: 'topic',
							// 文章骨架：把选题阶段生成的大纲直接带出来，创作台骨架框预填、可改。
							// 有选题就沿用大纲（不是留空让 Agent 重新搭）；没有大纲时留空，
							// 交给写稿阶段「④ 出骨架」按同一套规则生成。
							skeleton: outlineToSkeleton(topic.outline_json)
						}
					})
					// 直接切到创作台，让人看到左侧配置 + 右侧预览
					setMod('创作台')
				}

				// 手工「开始创作」→ 建草稿 → 触发写作。只有这里会真的开跑。
				// 配置里选了写作技能就按它写（skillClass 一起传，A/B 门禁不同）；
				// 没选就留空，让数据层兜底路由（老选题兼容）。
				const startDraft = async (cfg) => {
					setPending((p) => Object.assign({}, p, { draft: true, draftId: cfg.draftId || 'new' }))
					try {
						// 重新生成 = 新建一篇（2026-11-13 改）。
						//
						// 原来这里是「原地回写 + 清产出 + 让 Agent 重写」，
						// 但 Agent 写回是异步的，任何失败都留下空稿，
						// 加了备份和回滚也只是兜底，治不了根。
						//
						// 现在老稿一字不动，新稿另起一条，标题后缀「· 重写」。
						// 最坏情况只是新稿没生成，不影响已有内容。
						let res = null
						if (cfg.draftId) {
							const baseTitle = String(cfg.title || cfg.theme || '未命名').trim()
							res = await apiPost('/api/workbench/drafts', {
								action: 'create',
								topicId: cfg.topicId || null,
								// 标题加后缀，列表里能一眼分清哪篇是哪篇
								title: baseTitle + ' · 重写',
								theme: cfg.theme,
								materials: cfg.materials,
								requirement: cfg.requirement,
								viewpoint: cfg.thesis,
								track: cfg.genre,
								// 发布账号（2026-12-01 加）：落到 drafts.account_slot
								accountSlot: (function () { console.log('[发布账号] startDraft 收到 cfg.accountSlot =', JSON.stringify(cfg.accountSlot)); return cfg.accountSlot || '' })(),
								skill: cfg.skill,
								skillClass: cfg.skillClass,
								config: Object.assign({}, cfg.config || {}, {
									// 记下它是从哪一篇重写来的，方便对照
									rewriteOf: cfg.draftId
								})
							})
							if (!res || res.ok === false) {
								throw new Error((res && res.error) || '新建重写稿失败')
							}
						} else {
							// 没有 draftId = 全新创作（从「＋ 新建创作」或选题带过来的空配置）。
							// 这一支 2026-11-13 被我误删过，导致 res 恒为 null，
							// 后面 res.id 直接抛 Cannot read properties of null。
							res = await apiPost('/api/workbench/drafts', {
								action: 'create',
								topicId: cfg.topicId || null,
								title: cfg.title,
								theme: cfg.theme,
								materials: cfg.materials,
								requirement: cfg.requirement,
								// 主论点单独存，不存 requirement 的副本
								viewpoint: cfg.thesis,
								track: cfg.genre,
								// 发布账号（2026-12-01 加）：落到 drafts.account_slot
								accountSlot: (function () { console.log('[发布账号] startDraft 收到 cfg.accountSlot =', JSON.stringify(cfg.accountSlot)); return cfg.accountSlot || '' })(),
								skill: cfg.skill,
								skillClass: cfg.skillClass,
								config: cfg.config
							})
							if (!res || res.ok === false) {
								throw new Error((res && res.error) || '新建草稿失败')
							}
						}
						await Promise.all([reloadTopics(), reloadDrafts()])
						setDraftCfg(null)
						try {
							const rows = await apiGet('/api/workbench/drafts')
							const saved = (rows.drafts || []).find((d) => d.id === res.id)
							if (!saved) throw new Error('未读到新建草稿的创作配置')
							await triggerAgent(ctx.remote, null, writingPrompt(draftWritingFocus(saved)))
							res.started = true
							flash('已开始创作：' + res.skill + '（' + res.skillClass + ' 类）' +
								(cfg.config && cfg.config.styleName ? '｜风格 ' + cfg.config.styleName : ''))
						} catch (terr) {
							const msg = String((terr && terr.message) || terr)
							flash(msg.startsWith('COOLDOWN')
								? ('草稿已建：会话正在跑，' + (msg.split(':')[1] || '稍') + ' 秒后再点，或先停止那一轮')
								: '草稿已建，但触发写作失败：' + msg)
						}
						// 把账号归属一并带回去：上层要用它把左栏表单恢复成「这篇」的状态
						// （见 ComposeStudio 的 onStart）。后端 create-draft 也回 accountSlot，
						// 但保险起见用 cfg 里的——它是用户当下选的，一定有。
						if (res) res.accountSlot = cfg.accountSlot
						return res        // 返回新建结果（含 id），创作台靠它启动轮询
					} catch (err) {
						flash('建草稿失败：' + String((err && err.message) || err))
						return null
					} finally {
						setPending((p) => { const n = Object.assign({}, p); delete n.draft; delete n.draftId; return n })
					}
				}

				// 创作库「＋ 新建创作」：全空配置，不挂选题
				const newConfig = () => {
					setDraftCfg({ topicId: null, title: '', theme: '', materials: '', requirement: '', genre: '' })
				}

				// 待写草稿「改配置」：带入已有配置，改完走 set-draft 回写
				const reconfigDraft = (draft) => {
					let cfg = {}
					try { cfg = JSON.parse(draft.config_json || '{}') } catch (err) { cfg = {} }
					setDraftCfg({
						draftId: draft.id,
						topicId: draft.topic_id || null,
						title: draft.title || '',
						theme: draft.theme || draft.title || '',
						materials: draft.materials || '',
						thesis: draft.viewpoint || '',
						requirement: draft.requirement || '',
						genre: draft.track || '',
						// 发布账号（2026-12-01 补）：改配置也要回显，否则
						// 从这条入口进来看到的是「未指定」，一保存就把原账号清掉了。
						accountSlot: draft.account_slot ? String(draft.account_slot) : '',
						skill: draft.skill || '',
						// 整块传下去，让抽屉把字数/风格/偏好一起回显（不是只回显字数）。
						config: cfg
					})
				}

				// 推进草稿到下一阶段
				// ⚠️ 风格必须一起带上：否则「写稿」用风格、「打磨/审稿」丢风格，
				// 后面几轮会把风格改回去。
				// 手工配图指令（2026-11-10 加）。
				// 配图从自动流程里摘出来了：文章还可能改，改了就得重配，白烧额度。
				// 只有用户在 formatted 阶段点「配图」并确认文章定稿，才会走这条。
				function composeImagesPrompt(draft) {
					const dir = (draft.path || '').replace(/\/$/, '')
					// 2026-11-17 重写。旧版有三处硬伤，都是实测出来的：
					//
					// 1) **图位描述从来没传给 Agent**。旧版只说「按图位数生成」，
					//    Agent 只能把整篇文章当 theme 丢给模型。实测 #39 的
					//    image_jobs.theme 是 2912 字全文，模型面对议论文抓不到画面，
					//    吐出来的是快递纸箱和抽象立方体。现在由 article-images.py
					//    plan 把每个图位对应的一段正文（约 400 字）切好给它。
					//
					// 2) **「按 styleCode 决定配图策略」是死代码**。config_json 里的
					//    styleCode 是**写作**风格（如 MS-008 墨鱼风格），跟画风
					//    没有关系，这一步选不出任何东西。改成 Agent 读全文自己选画风。
					//
					// 3) **imgs/prompts/ 全空**，18 篇已配图草稿无一例外，违反
					//    SKILL.md 第 147 行「先落 prompt 再生成」。现在由
					//    article-images.py write 强制落盘，不让 Agent 手写 YAML
					//    （`aspect: 16:9` 不加引号会被 YAML 解析成整数）。
					return [
						'[手工配图] draft #' + draft.id + '《' + (draft.title || '') + '》',
						'',
						'用户已确认这篇文章定稿，现在要配图。草稿目录：' + dir,
						'',
						'⛔ 不要改正文。配图这一步只处理图。',
						'',
						'## 第一步：让脚本切段（不要自己切）',
						'',
						'跑 `python dsh-workbench/tools/article-images.py plan ' + dir + '`。',
						'它按图位把正文切成段，每段约 400 字，**段落整段取、不切半句、不跨图位**。',
						'返回的 items 里，每个正文图位带 `segment`（该图对应的正文）和 `form`（内容形态）。',
						'如果 `ok=false`，先按 `error` 改 draft.md 的图位前缀，再重跑。',
						'',
						'## 第二步：先查这篇有没有固定配图角色（**必做，别跳过**）',
						'',
						'跑 `python dsh-workbench/tools/article-images.py character ' + dir + ' --draft-id ' + draft.id + '`。',
						'',
						'结果分两种，**走哪条由它决定，不由你判断**：',
						'',
						'**A. `hasCharacter: true`** —— 这个账号配了角色，整篇（封面 + 正文图）**必须用这个角色**：',
						'- 把 `refPath` 作为**基准图**，人设、画风、配色、线条都照着它走，别画成另一个人/另一只。',
						'- 角色是「同一个 IP」的意思：这一篇所有图里出现的形象必须是同一只，跟基准图一致。',
						'- **不用自己选画风**，角色本身就是风格。跳过下面的「定画风」。',
						'- 生图时把 `--character <refPath>` 传给 image-gen（见第六步）。',
						'',
						'**B. `hasCharacter: false`** —— 没配角色，按老办法自己选画风（见下）。',
						'',
						'## 第三步：定画风（**只在 B 情况下做**）',
						'',
						'先跑 `python dsh-workbench/tools/article-images.py style-log --recent 3`。',
						'`avoid` 里的风格最近三篇用过两次以上，换一个。',
						'',
						'然后读全文，自己判断这篇该用什么画风：',
						'- 风格由**内容**定，不由赛道定。同一个赛道写民生素材和写科技评论，画风不该一样。',
						'- 读 `dsh-workbench/配图路线.md` 第一节的「核心对象→视觉风格」对照，但**那只是参考**。',
						'- 375 个风格分 10 组（FA 国际社论幽默 / FB 经典绘本 / FC 现代平面 / FD 日本当代插画 / FE 新国风 / FF 3D黏土 / FG 动漫赛璐璐 / FH 先锋实验 / FI 写实摄影 / CS 自建）。',
						'- 用 `python dsh-workbench/tools/image-gen.py catalog` 查可用 ID，选定一个。',
						'- **整篇正文图共用同一个风格**（同一篇里风格跳来跳去会散），封面也用这个风格。',
						'',
						'## 第三步：逐个图位提炼画面描述',
						'',
						'对每个正文图位：读它的 `segment` 和 `desc`（原图位描述），提炼成一句**画面描述**。',
						'',
						'写画面描述的硬要求：',
						'- 20–60 字，写**看得见的东西**：在哪、有什么、光从哪来、人在做什么。',
						'  少于 20 字 `article-images.py check` 会判「内容太短」，等于白写，别偷懒。',
						'- 必须是**只有这篇文章会有的细节**。「一个人在思考」是废的，「手指停在付款按钮上没按下去」才有用。',
						'- 不要写「体现」「传达」「象征」这类不可画的话，也不要写 emoji。',
						'- 信息位（图表/清单/对比）的内容必须逐字来自 `segment`，不许自己编数字。',
						'- 图中若有文字，用中文直写要显示的那几个字。',
						'',
						'`form` 决定形态，别搞混：',
						'· 场景还原 → 一个具体时刻 · 对比两栏 → A/B 并置 · 数据图表 → 数字来自正文',
						'· 概念隐喻 → 绑定文章的核心张力 · 流程步骤 → 先后顺序 · 清单要点 → 条目化 · 结构分层 → 层级分明',
						'',
						'## 第四步：封面单独做（要看全文，不是某一段）',
						'',
						'封面跟正文图不是一回事：正文图对应某一段，**封面对应整篇**。',
						'读完整篇之后，提炼一个 15–30 字的画面描述，只画一个核心意象。',
						'封面规范（`配图路线.md` 第四节）：',
						'- **整幅铺满，不允许纯色留白区**；主体占画面高度一半以上；元素不超过 3 个。',
						'- 画幅 2.35:1，微信里只展示 345×147px，**缩略图里认不出就等于白做**。',
						'- **封面一律不写字。** 只画画面。要压标题字走别的功能，不在生图这一步做。',
						'  所以 prompt 里不要出现「写着 / 文字 / 粗体 / 标题字」这类词——',
						'  一旦出现，模型就会自己往画面上编字，实测编出过英文（Keep Going）和俄文。',
						'',
						'## 第五步：落盘 prompt（用脚本写，不要手写）',
						'',
						'把提炼结果写成 JSON，然后交给脚本：',
						'```',
						'{"cover": {"prompt": "封面画面描述"},',
						' "items": [{"index": 1, "prompt": "第1张的画面描述"}, {"index": 2, "prompt": "…"}]}',
						'```',
						'存成 `' + dir + '/spec.json`，跑：',
						'`python dsh-workbench/tools/article-images.py write ' + dir + ' --spec ' + dir + '/spec.json`',
						'它会写出 `imgs/prompts/img-01.md` … 和 `imgs/prompts/cover.md`（frontmatter 由脚本生成）。',
						'',
						'## 第六步：生成图片（**一条命令，并发跑完**）',
						'',
						'把画风 ID 和草稿 id 传给脚本，它会一次建好整组任务并**并发出图**：',
						'```',
						'python dsh-workbench/tools/article-images.py generate ' + dir + ' --style <画风ID> --draft-id ' + draft.id,
						'```',
						'',
						'**如果第二步查到 `hasCharacter: true`，命令照样这样跑** —— `generate` 内部会',
						'自己读草稿的账号角色并接进基准图，你不用额外传 `--character`。',
						'这时候 `--style` 仍然要传（角色不做画风的事），画风按角色的调性挑一个贴近的。',
						'',
						'**必须用这一条命令，不要自己拼 image-gen.py 的单张命令。**',
						'理由：实测过，逐张 `image-gen.py run` 会让 4 张图串行排队，',
						'每张 40 秒以上，整组要等两三分钟。`generate` 内部建 series 后调',
						'`run_series`（线程池，默认 3 路并发），墙钟时间大幅下降。',
						'',
						'返回里 `count` 是总张数、`run.workers` 是实际并发路数。',
						'若 `ok=false`，先看 `error` 和 `run.failed`，多半是某张图生成了但违规/超时，',
						'改那张的画面描述后重跑同一条命令即可（已完成的不重做）。',
						'',
						'## 第七步：看图 + 校验',
						'',
						'- 逐张打开看。封面必看五条：主体够大、345px 认得出、没有纯色块、跟文章相关、',
						'  **画面里一个字都不该有**（模型有时会自己添字，出现了就删掉 prompt 里的写字词重生成）。',
						'- 正文图对照 `segment` 看：画的是不是这段在说的事？不对就改画面描述重生成，不要将就。',
						'- 跑 `python dsh-workbench/tools/article-images.py check ' + dir + '` 确认 prompt 齐全。',
						'- 跑 `check-cover.py` 和 `check-image-log.py`。',
						'',
						'## 第八步：收尾',
						'',
						'- 图放进 `imgs/`（cover.png + img-01.png…）。',
						'- 记风格流水：`article-images.py style-log --append ' + (dir.split(/[\\/]/).pop() || '') + ' <风格ID> <媒介>`',
						'- 回写 cover / imagesCount。',
						'- **不带 --allow-placeholder 重跑 finalize.py**，把真图插进 article.html。',
						'- 跑 `check-all.py ' + dir + ' --stage=layout` 确认，回写 status=illustrated。'
					].join('\n')
				}

				const composeImages = async (draft) => {
					// 已经在配图中的，直接拦掉。前端按钮也会置灰，
					// 这里是第二道防线：万一按钮状态没刷新，也不让重复投递烧额度。
					if (isIllustrating(draft)) {
						flash('这篇正在配图中，等它跑完再点')
						return
					}
					// 先写标记再投递：投递是异步的，先写才能让界面立刻变成「配图中」。
					// 标记写失败不阻断投递，只是按钮不会变灰。
					try {
						const cfg = JSON.parse((draft && draft.config_json) || '{}')
						cfg.illustratingAt = Date.now()
						await apiPost('/api/workbench/gzh', {
							action: 'set-draft', id: draft.id,
							configJson: JSON.stringify(cfg)
						})
						if (props.onReload) props.onReload()
					} catch (e) { /* 标记失败不影响投递 */ }
					setPending((p) => Object.assign({}, p, { advance: true, advanceId: draft.id }))
					try {
						await triggerAgent(ctx.remote, null, composeImagesPrompt(draft))
						flash('已投递给 Agent 配图：' + (draft.title || '').slice(0, 16))
					} catch (err) {
						const msg = String((err && err.message) || err)
						flash(msg.startsWith('COOLDOWN')
							? ('会话正在跑，' + (msg.split(':')[1] || '稍') + ' 秒后再点')
							: '投递失败：' + msg)
						// 投递失败要把标记清掉，否则按钮会灰 30 分钟
						try {
							const cfg2 = JSON.parse((draft && draft.config_json) || '{}')
							delete cfg2.illustratingAt
							await apiPost('/api/workbench/gzh', {
								action: 'set-draft', id: draft.id,
								configJson: JSON.stringify(cfg2)
							})
							if (props.onReload) props.onReload()
						} catch (e2) { /* ignore */ }
					} finally {
						setPending((p) => { const n = Object.assign({}, p); delete n.advance; delete n.advanceId; return n })
					}
				}


				const advanceDraft = async (draft) => {
					setPending((p) => Object.assign({}, p, { advance: true, advanceId: draft.id }))
					try {
						await triggerAgent(ctx.remote, null, writingPrompt(draftWritingFocus(draft)))
						flash('已触发：' + (DRAFT_ACTION[draft.status] || '推进'))
						return true
					} catch (terr) {
						const msg = String((terr && terr.message) || terr)
						flash(msg.startsWith('COOLDOWN')
							? ('会话正在跑，' + (msg.split(':')[1] || '稍') + ' 秒后再试')
							: '触发失败：' + msg)
					} finally {
						setPending((p) => { const n = Object.assign({}, p); delete n.advance; delete n.advanceId; return n })
					}
				}

				// 读全文（node 半从宿主磁盘读，并做 markdown → HTML）

				// 发布到指定公众号（2026-11-20 加）
				//
				// 流程：点「发布」→ 弹框选号 → 选完投递指令。
				// 为什么不直接发：设置里最多 5 个号，不选就得猜，多号用户没法指定。
				const publishDraft = async (draft, account, mode) => {
					// 每一步都 flash 一次（2026-11-21 加）。
					//
					// 为什么：上一版点【投进草稿箱】完全没动静，界面上连一句提示都没有，
					// 分不清是「按钮没绑上」「弹窗没开」还是「投递失败被吞了」。
					// 现在每过一个关口报一次，卡在哪一步一眼能看出来。
					// 投递是低频操作，多几句提示不吵，就留在代码里。
					const step = (m) => { try { flash(m) } catch (e) { /* 提示失败不该阻断投递 */ } }
					step('① 已收到点击，准备投递…')
					setPending((p) => Object.assign({}, p, { publish: true, publishId: draft.id }))
					try {
						// 记住这次选的号，下次打开弹窗默认还是它（配了多个号时少点一次）。
						publishLastSlot = account && account.slot ? account.slot : 0
						if (!account || !account.appId) throw new Error('没有拿到目标公众号（account 为空）')
						step('② 目标账号：' + account.name + '（账号 ' + account.slot + '）')
						let t = writingPrompt(Object.assign(draftWritingFocus(draft), { publishAccount: account }))
						// 公众号没有「直接发布」接口，这条路径只有一种终点：进草稿箱。
						// mode 仍照传，留给脚本内部区分（目前恒为 draft）。
						t += '\n\n**【发布方式】只进草稿箱（draft）——调 draft/add 投进「'
							+ String((account && account.name) || '目标账号')
							+ '」的草稿箱，不群发。投递成功后告诉用户去公众号后台确认，再手动群发。'
							+ '群发需要认证号与后台操作，本流程不代做。**'
						step('③ 指令已生成（' + t.length + ' 字），正在投递给 Agent…')
						await triggerAgent(ctx.remote, null, t)
						step('④ 投递成功。Agent 已接手，会调 draft/add 投进「' + account.name + '」的草稿箱')
						setPublishBox(null)
					} catch (terr) {
						const msg = String((terr && terr.message) || terr)
						// 失败必须说出来；弹窗留着不关 —— 把弹窗关掉等于把错误也关掉了。
						step(msg.startsWith('COOLDOWN')
							? ('投递被拦：目标会话正在跑，' + (msg.split(':')[1] || '稍') + ' 秒后再试')
							: ('投递失败：' + msg))
					} finally {
						setPending((p) => { const n = Object.assign({}, p); delete n.publish; delete n.publishId; return n })
					}
				}

				const openPreview = async (draft) => {
					setPreview({ title: draft.title, file: '', text: '', html: '', loading: true, error: '' })
					try {
						const data = await apiGet('/api/workbench/draft-content?id=' + draft.id)
						setPreview({
							title: draft.title, file: data.file, text: data.text || '',
							html: data.html || '', kind: data.kind, sourceFile: data.sourceFile, layoutStale: data.layoutStale || data.kind === 'markdown',
							loading: false, error: ''
						})
					} catch (err) {
						setPreview({
							title: draft.title, file: '', text: '', html: '', loading: false,
							error: '读不到全文：' + String((err && err.message) || err)
						})
					}
				}

				const removeDraft = async (draft) => {
					try {
						await apiPost('/api/workbench/drafts', { action: 'delete', id: draft.id })
						setSelDraft(null)
						flash('已删除草稿')
						await reloadDrafts()
					} catch (err) {
						flash('删除失败：' + String((err && err.message) || err))
					}
				}

				const enqueue = async (row, preset) => {
					setPending((p) => Object.assign({}, p, { [row.key]: true }))
					try {
						const res = await apiPost('/api/workbench/jobs', {
							title: row.title, platform: row.platform, hot: row.hot,
							url: row.url, date: row.date, key: row.key,
							// 赛道（genre）：决定路由到哪个 skill，与账号定位无关
							track: (preset && preset.genre) || guessGenre(row),
							preset: preset || null,
							note: '来自 ' + row.date + ' ' + row.platform + ' 热榜' +
								(preset && preset.count ? '；预设 ' + preset.count + ' 个角度' : '')
						})
						await reloadJobs()
						// 合并触发：队列里没有 running 的任务时才投递分析指令
						// （连点多条只会跑一轮，而不是每条一轮）
						const jobList = await apiGet('/api/workbench/jobs')
						const busy = (jobList.jobs || []).some((j) => j.status === 'running')
						// 只有「队列里已排着同一条」才不投递——那种情况 Agent 那轮会一起处理。
						// 重跑（rerunOf）**必须投递**：它是新的一条 pending，
						// 不投递就永远挂在那儿没人管。2026-11-15 踩过这个坑。
						if (res.updated) {
							flash('已在队列里，预设已更新')
						} else if (res.duplicate) {
							// 正常不会走到这里（后端已允许重跑），留作兜底
							flash('这条已经分析过了（' + (res.status || '—') + '），不再重复入队')
						} else if (busy) {
							flash('已入队：分析进行中，这批会一起处理')
						} else {
							try {
								// 带上 focus：让 Agent 优先处理用户刚点的这条，而不是 FIFO 最旧的
								await triggerAgent(ctx.remote, null, analysisPrompt({
									id: res.id, title: row.title,
									// preset 一起带过去，指令里要用
									preset: preset || null
								}))
								flash(res.rerunOf
									? '重新生成中：之前 ' + ((preset && preset.count) || 2) + ' 个选题保留，这次新增同样数量'
									: '已入队并触发分析：' + row.title.slice(0, 14))
							} catch (terr) {
								const msg = String((terr && terr.message) || terr)
								flash(msg.startsWith('COOLDOWN')
									? '已入队：会话正在跑，这批会一起处理'
									: '已入队，但触发分析失败：' + msg)
							}
						}
					} catch (err) {
						flash('入队失败：' + String((err && err.message) || err))
					} finally {
						setPending((p) => { const n = Object.assign({}, p); delete n[row.key]; return n })
					}
				}

				const topicStatus = async (row, status) => {
					setPending((p) => Object.assign({}, p, { status: true }))
					try {
						await apiPost('/api/workbench/topics', { action: 'set-status', id: row.id, status })
						setSelPlan((cur) => (cur && cur.id === row.id ? Object.assign({}, cur, { status }) : cur))
						flash(status === 'selected' ? '已选定，可以建草稿了' : '已改回候选')
						await reloadTopics()
					} catch (err) {
						flash('改状态失败：' + String((err && err.message) || err))
					} finally {
						setPending((p) => { const n = Object.assign({}, p); delete n.status; return n })
					}
				}

				const removeTopic = async (row) => {
					setPending((p) => Object.assign({}, p, { remove: true }))
					try {
						await apiPost('/api/workbench/topics', { action: 'delete', id: row.id })
						setSelPlan(null)
						flash('已删除该选题方案')
						await reloadTopics()
					} catch (err) {
						flash('删除失败：' + String((err && err.message) || err))
					} finally {
						setPending((p) => { const n = Object.assign({}, p); delete n.remove; return n })
					}
				}

				// 素材行的状态：入队了还是已生成选题
				const rowState = {}
				jobs.forEach((j) => { if (j.source_key) rowState[j.source_key] = (j.status === 'done' ? 'analyzed' : 'queued') })
				topics.forEach((t) => { if (t.source_key) rowState[t.source_key] = 'analyzed' })

				let view
				// 「设置」已提到外层 AppShell，这里不再有设置模块。
				if (mod === '首页') view = h(Dashboard, {
					// topics / drafts 用外层已经加载好的内存数据：
					// 首页只需要按 id 反查，不必为同一个列表再请求一次。
					topics, drafts,
					onToast: flash,
					// 战报指标点击跳模块要用它。
					// 2026-11-26 踩过：这里漏传，指标点了完全没反应 ——
					// 组件里 onClick 调 props.setMod 是 undefined，只会在控制台报错。
					setMod,
					// 「开始写 / 去创作」复用选题库那条路：openConfig 会把选题带进创作配置弹窗。
					onStart: openConfig,
					// 「看稿 / 继续写」跳创作库并选中这一篇。
					onOpenDraft: (d) => { setSelDraft(d); setMod('我的创作') },
					// 素材行的【生成选题】复用热榜那条入队链路：
					// setDialogRow → EnqueueDialog（选赛道/角度/条数）→ 分析队列。
					// 不另造一条并行入口 —— 素材在选题阶段和热榜条目是同一种东西。
					onPick: (row) => setDialogRow(row),
					// 对标监测里的【二创】→ 复用对标账号页那条 makeRemixTopic 链路：
					// setRemixJobRow → EnqueueDialog（选角度/条数）→ 分析队列。
					onRemixBench: makeRemixTopic,
					// 对标监测里的【去创作】→ 跳过选题，带原文直接进创作台
					onWriteFromBench: writeFromBench,
					// 战报里「待出图/已出图/图片素材」要点进绘图工作台。
					// 绘图是**另一个子工作台**（APPS 里的 image），不是本 app 的模块，
					// 所以不能只 setMod —— 得走 layout.selectPanel 切面板，
					// 和顶部那排 app 标签用的是同一个动作。
					onGoImage: (mod) => {
						const L = ctx && ctx.layout
						if (L && typeof L.selectPanel === 'function') {
							try { L.selectPanel('image') }
							catch (e) { if (props.onToast) flash('切不到绘图工作台：' + String((e && e.message) || e)) }
						} else if (flash) {
							flash('当前环境切换不了工作台（缺 layout 服务），请点顶部「绘图」标签')
						}
					}
				})
				else if (mod === '技能包') view = h(SkillPack, { pack: app.pack })
				else if (mod === '每日热榜') view = h(HotRankLibrary, {
					rowState, pending, onPick: (row) => setDialogRow(row), error: dbError,
					// 2026-11-21：手动投料入口已移除，这个功能并进了「灵感笔记」。
					// 热榜这里只保留「入选题库」这一条正路（onPick → 分析队列）。
					// 旧的 InboxDialog / submitInbox 已一并删除：灵感笔记走自己的
					// /api/workbench/inspirations 路由，落图复用 materials/inbox 目录，
					// 但记录进 inspirations 表 —— 能查、能管、能挂标签，比只落 json 文件强。
				})
				else if (mod === '资讯雷达') view = h(NewsRadar, {
					// 入选题库复用热榜那条链路（setDialogRow → EnqueueDialog → 分析队列），
					// 不多造一条并行入口 —— RSS 条目和热榜条目在选题阶段是同一种东西。
					onPick: (row) => setDialogRow(row)
				})
				else if (mod === '爆文库') view = h(ViralLibrary, {
					rowState, pending, onPick: (row) => setDialogRow(row), error: dbError,
					// 看到一条爆文有想法 → 就地记灵感，来源自动填这篇
					onInspired: (row, platform) => setInspireBox({ row, platform })
				})
				else if (mod === '创作台') view = h(ComposeStudio, {
					preset: composePreset || {},
					// 创作台点【新建创作】时清掉外层缓存的选题，
					// 否则切走再切回会被旧选题覆盖。
					onResetPreset: () => setComposePreset(null),
					onStart: async (cfg) => {
						const r = await startDraft(cfg)
						// 2026-12-01 改：建稿成功后**不再把 preset 清成 null**。
						//
						// 原来 `setComposePreset(null)` 会把左栏表单整块重置 ——
						// 用户填的主题、发布账号、字数全部变回空。
						// 用户的原话是「创作后回来又是空的，我原先选择的是墨鱼图解」：
						// 稿子其实建好了（account_slot 也对），但界面回到了空白表单，
						// 让人以为「选好的账号丢了」。
						//
						// 现在改成把 preset 换成「刚建好的这篇」：
						// 左栏继续显示这份配置（含发布账号），右栏也能接着轮询进度。
						// 想开新的一篇，点【＋ 新建创作】—— 那条路会调 onResetPreset。
						if (r && r.id) {
							setComposePreset(Object.assign({}, cfg, {
								draftId: r.id,
								// cfg.accountSlot 是 Number 或 ''，这里统一成字符串供 select 使用
								accountSlot: r.accountSlot === undefined || r.accountSlot === null || r.accountSlot === ''
									? (cfg.accountSlot === undefined || cfg.accountSlot === null || cfg.accountSlot === ''
										? '' : String(cfg.accountSlot))
									: String(r.accountSlot),
							}))
						}
						return r
					},
					// 阶段推进与配图：直接复用创作库那两个函数，行为完全一致
					onAdvance: advanceDraft,
					onComposeImages: composeImages,
					onReload: reloadDrafts,
					onToast: flash,
					onOpenDraft: (id) => { setMod('我的创作'); setSelDraft((drafts || []).find((x) => x.id === id) || null) }
				})
				else if (mod === '选题库') view = h(TopicLibrary, {
					topics, jobs, drafts, loading, error: dbError, sel: selPlan, busy: !!pending.draft,
					onOpen: setSelPlan, onStatus: topicStatus, onRemove: removeTopic,
					onCreateDraft: openConfig,
					onGenerateDaily: generateDailyTopics
				})
				else if (mod === '灵感笔记') view = h(InspirationLibrary, {
					items: inspirations, loading, error: dbError, busy: !!pending.draft,
					onAdd: addInspiration, onSet: setInspiration, onRemove: removeInspiration,
					onMakeTopic: makeTopicFromInspiration, onToast: flash,
					// 参考图点开放大（2026-11-21 修）：
					// 组件里一直在调 props.onZoom，但挂载处漏传了这个 prop ——
					// 点图完全没反应。复用封面那个放大层（coverBox），
					// 它已经处理好 Esc 关闭、点空白关闭、下载按钮。
					onZoom: (img) => setCoverBox({
						src: img.path
							? ('/api/workbench/asset?p=' + encodeURIComponent(relToWorkspace(img.path)))
							: img.dataUrl,
						title: img.name || '参考图',
						sub: ''
					})
				})
				else if (mod === '对标账号') view = h(BenchAccountLibrary, {
					accounts: benchAccounts, articles: benchArticles,
					loading, error: dbError, busy: !!pending.draft,
					onSaveAccount: saveBenchAccount, onRemoveAccount: removeBenchAccount, onLookup: lookupBenchAccount,
					onLookupByUrl: lookupBenchAccountByUrl,
					onRemix: makeRemixTopic,
					// 对标账号页文章列表的【去创作】→ 和首页同一条 writeFromBench 链路
					onWriteFromBench: writeFromBench,
					onViewArticle: viewBenchArticle, onRemoveArticle: removeBenchArticle,
					onListArticles: listBenchArticles, onFetchArticle: fetchBenchArticle,
					onSaveArticle: saveBenchArticleBody, onReload: reloadBench,
					onFetchArticleByUrl: fetchBenchArticleByUrl,
					onDistill: distillBenchAccount, onToast: flash
				})
				else if (mod === '风格库') view = h(StyleLibrary, { onToast: flash })
				else if (mod === '我的创作') view = h(DraftLibrary, {
					drafts, loading, error: dbError, sel: selDraft, busy: !!pending.advance || !!pending.draft,
					// 弹窗状态由本作用域持有（要用 ctx.remote 和 pending），
					// 但**渲染**交给 DraftLibrary —— 点按钮和画弹窗在同一个组件里，
					// 才不会再出现「点了没反应」。2026-11-21 修。
					publishBox: publishBox, setPublishBox: setPublishBox, pending: pending,
					onSubmitPublish: publishDraft,
					// 排版面板：状态在 AppView，渲染在 DraftLibrary（见 TypesetPanel）
					typesetBox: typesetBox, setTypesetBox: setTypesetBox,
					onTypeset: (draft) => setTypesetBox(draft || null),
					// 面板里「复制成功」之类的一次性提示要用宿主的 flash
					onToast: flash,
					runningId: pending.advanceId || pending.draftId || null,
					onOpen: setSelDraft, onAdvance: advanceDraft, onRemove: removeDraft,
					onPreview: openPreview,
					onZoomCover: (src, title, sub) => setCoverBox({ src, title, sub }),
					// 点「入草稿箱」先弹选号框（2026-11-21 改）
					//
					// 配了多个号就必须让人选，不能猜。只有 1 个号时直接预选上，
					// 少点一次；多个号时预选第一个（公众号后台那边默认也是第一个号），
					// 但人随时能改。账号名与 AppId 都显示出来，避免同名号选错。
					onPublish: (draft) => {
						const accs = wechatAccounts()
						if (!accs.length) {
							flash('还没有配置公众号。先去「设置」填 AppId / AppSecret。')
							return
						}
						setPublishBox({
							draft,
							accounts: accs,
							account: accs.length === 1 ? accs[0] : (publishLastSlot
								? (accs.find((a) => a.slot === publishLastSlot) || accs[0])
								: accs[0]),
							mode: 'draft'
						})
					},
					onEdit: (draft) => {
						let cfg = {}
						try { cfg = JSON.parse(draft.config_json || '{}') } catch (err) { cfg = {} }
						setComposePreset({
							draftId: draft.id,
							topicId: draft.topic_id || null,
							title: draft.title || '',
							theme: draft.theme || draft.title || '',
							materials: draft.materials || '',
							thesis: draft.viewpoint || '',
						requirement: draft.requirement || '',
							genre: draft.track || '',
							// 回显这篇草稿原本的发布账号（2026-12-01 加）
							accountSlot: draft.account_slot ? String(draft.account_slot) : '',
							skill: draft.skill || '',
							config: cfg,
							status: draft.status,
							word_count: draft.word_count
						})
						setMod('创作台')
					},
					onNewConfig: newConfig, onReconfig: reconfigDraft,
					onComposeImages: composeImages,
					onReload: reloadDrafts,
					// 用复核候选替换标题（2026-11-18）。
					// 只在用户点选时执行 —— 复核结果本身不自动改标题。
					onPickTitle: async (draft, cand) => {
						const next = typeof cand === 'string' ? cand : (cand && cand.title)
						if (!draft || !draft.id || !next) return
						try {
							const r = await apiPost('/api/workbench/drafts', {
								op: 'select-draft-title', id: draft.id, title: next, version: draft.retitle_version
							})
							if (!r || r.ok === false) {
								throw new Error((r && r.error) || '保存失败')
							}
							flash('标题已替换')
							await reloadDrafts()
						} catch (err) {
							flash('替换失败：' + String((err && err.message) || err))
						}
					},
					// 制作封面：记下意图 → 切到绘图台。
					//
					// 顺序**必须**是先写意图再切面板：切面板是同步生效的，
					// 反过来的话绘图台挂载时读不到意图，就成了「跳过去但没关联」。
					// 切面板复用顶部 Tab 那套 ctx.layout.selectPanel —— 那是宿主唯一
					// 的公开切面板接口（selectPanel 只收 id，没有参数通道，所以才要这个邮箱）。
					onMakeCover: (r) => {
						if (!r || !r.id) { flash('这篇没有 id，没法关联'); return }
						JumpIntent.toCover(r.id)
						const L = ctx && ctx.layout
						if (!L || typeof L.selectPanel !== 'function') {
							// 切不过去就把意图撤掉，否则它会一直挂着，
							// 用户下次自己手动进绘图台会莫名其妙关联到这篇。
							JumpIntent.pending = null
							flash('切不到绘图台：当前 DSH 没有提供 layout 服务')
							return
						}
						try {
							L.selectPanel('image')
						} catch (err) {
							JumpIntent.pending = null
							flash('切换失败：' + String((err && err.message) || err))
						}
					}
				})
				else if (mod === '发布管理') view = h(PublishLibrary, {
					// 查看全文：复用「全文」窗口那套（TextPreview），
					// 传一个只带 id/title 的最小对象就能用。
					onViewArticle: (pub) => {
						if (!pub || !pub.draft_id) { flash('这条记录没有关联草稿'); return }
						const d = (drafts || []).find((x) => x.id === pub.draft_id)
						openPreview(d || { id: pub.draft_id, title: pub.draft_title || ('草稿 #' + pub.draft_id) })
					},
					publishes, loading: false, error: dbError, sel: selPublish,
					onOpen: setSelPublish, onToast: flash
				})
				else view = h('div', { style: S.body },
					h('div', { style: S.head }, h('h1', { style: S.h1 }, app.label + ' · ' + mod),
						h('p', { style: S.sub }, '这个工作台的模块待实现。')),
					h('div', { style: S.placeholder }, '（空视图）'))

				// AppShell 把侧边栏渲染器交回来（见 AppShell 里 children 是函数的分支）：
				// 布局在外壳，模块状态在这里，各管各的。
				return h(AppShell, { currentKey: app.key, ctx: ctx, mod, onMod: setMod },
					({ sidebar }) => [
						// 侧边栏：只有多模块的工作台才需要
						app.modules.length > 1
							? h('div', {
								key: 'nav',
								style: {
									flex: '0 0 176px', minWidth: 0, overflowY: 'auto',
									padding: '14px 10px',
									borderRight: '1px solid color-mix(in srgb, var(--dsw-alias-label-primary) 14%, transparent)'
								}
							}, sidebar(app.modules, mod, setMod))
							: null,
						// ⚠️ 这层必须是**有界高度的 flex 容器**，不能是 overflow:auto 的滚动盒。
						//
						// 原因（2026-11-21 修）：S.page 是 height:100% 的列向 flex，它要生效，
						// 父元素必须有一个**确定的**高度。原来这层只写了 flex:1 1 auto + overflow:auto，
						// 它自己虽然在 flex 里、高度有界，但它对子元素来说是个「自动高度」的块级盒 ——
						// 于是 S.page 的 height:100% 找不到可解析的百分比基准，退化成内容高度，
						// 整页跟着内容一路撑到自然高度，滚轮交给最外层。
						//
						// 表现就是截图里右侧那一大块空白：页面只铺到内容那么多，
						// 剩下的视口留在工作区外面，看着像「高度随意」。
						//
						// 改法：display:flex + flexDirection:column，让 S.page 成为 flex 子项
						// （flex:1 1 auto 拿到的是父容器的**剩余高度**，与百分比无关），
						// 有界高度就此建立，S.body 的 overflow:auto 也才真正滚得动。
						h('div', {
							key: 'main',
							style: {
								flex: '1 1 auto', minWidth: 0, minHeight: 0,
								display: 'flex', flexDirection: 'column'
							}
						},
							h('div', { style: S.page },
					view,
					preview ? h(TextPreview, {
						title: preview.title, file: preview.file, text: preview.text, html: preview.html,
						kind: preview.kind, sourceFile: preview.sourceFile, layoutStale: preview.layoutStale,
						loading: preview.loading, error: preview.error,
						onClose: () => setPreview(null), onToast: flash
					}) : null,
					// 记下灵感弹窗（2026-11-21 加）：从爆文库某行打开，来源已预填。
					inspireBox ? h(InspirationDialog, {
						row: inspireBox.row, platform: inspireBox.platform,
						onClose: () => setInspireBox(null),
						onAdd: addInspiration,
						onToast: flash
					}) : null,
					// 封面放大：点创作库的封面缩略图打开。交互照生图工作台那套——
					// 点击任意处或按 Esc 关闭，不抢鼠标。
					coverBox ? h('div', {
						style: {
							position: 'fixed', inset: 0, zIndex: 60, background: 'rgba(0,0,0,0.85)',
							display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
							padding: '28px', cursor: 'zoom-out'
						},
						onClick: () => setCoverBox(null)
					},
						h('img', {
							style: {
								maxWidth: '92vw', maxHeight: '78vh', objectFit: 'contain',
								borderRadius: '8px', boxShadow: '0 24px 70px rgba(0,0,0,0.55)'
							},
							src: coverBox.src, alt: coverBox.title || '封面预览'
						}),
						h('div', {
							style: {
								marginTop: '14px', color: '#fff', fontSize: '12.5px',
								textAlign: 'center', maxWidth: '80vw'
							},
							// 点按钮区不关闭弹层——否则想点下载会先把弹层关掉
							onClick: (e) => e.stopPropagation()
						},
							coverBox.title ? h('div', { style: { fontWeight: 650, lineHeight: 1.5 } }, coverBox.title) : null,
							coverBox.sub ? h('div', { style: { opacity: 0.7, marginTop: '4px' } }, coverBox.sub) : null,
							// 下载：<a download> 直接存文件，不走 JS 拼 Blob。
							// 文件名用草稿标题，清掉文件系统不接受的字符。
							h('div', { style: { marginTop: '12px', display: 'flex', gap: '8px', justifyContent: 'center' } },
								h('a', {
									href: coverBox.src,
									download: (String(coverBox.title || '封面')
										.replace(/[\\/:*?"<>|]/g, '_')
										.slice(0, 40) || '封面') + '-封面.png',
									style: {
										padding: '7px 18px', borderRadius: '8px', cursor: 'pointer',
										background: 'rgba(255,255,255,0.94)', color: '#111',
										fontSize: '13px', fontWeight: 600, textDecoration: 'none',
										display: 'inline-block'
									},
									onClick: (e) => e.stopPropagation()
								}, '下载封面'),
								h('button', {
									type: 'button',
									style: {
										padding: '7px 16px', borderRadius: '8px', cursor: 'pointer',
										background: 'transparent', color: 'rgba(255,255,255,0.85)',
										border: '1px solid rgba(255,255,255,0.35)', font: 'inherit', fontSize: '13px'
									},
									onClick: () => setCoverBox(null)
								}, '关闭')),
							h('div', { style: { opacity: 0.45, marginTop: '10px' } }, '点击任意处或按 Esc 关闭'))) : null,
					dialogRow ? h(EnqueueDialog, {
						row: dialogRow,
						onClose: () => setDialogRow(null),
						onConfirm: (row, preset) => enqueue(row, preset)
					}) : null,
					// 灵感笔记的生成选题配置框：与热榜共用同一个组件，
					// 区别只在 onConfirm 走灵感那条入队逻辑。
					inspireJobRow ? h(EnqueueDialog, {
						row: inspireJobRow,
						onClose: () => setInspireJobRow(null),
						onConfirm: (row, preset) => enqueueInspiration(row, preset)
					}) : null,
					// 对标账号的二创配置框：还是同一个组件，
					// onConfirm 走二创那条入队逻辑（预设里带 benchArticleId）。
					remixJobRow ? h(EnqueueDialog, {
						row: remixJobRow,
						onClose: () => setRemixJobRow(null),
						onConfirm: (row, preset) => enqueueRemix(row, preset)
					}) : null,
					draftCfg ? h(DraftConfig, {
						preset: draftCfg,
						onClose: () => setDraftCfg(null),
						onStart: startDraft,
						onToast: flash,
					}) : null,
					toast ? h('div', { style: S.toast }, toast) : null
							))            // 收 h('div', {style: S.page})
						]                 // 收 render-prop 返回的数组
					)                     // 收 h(AppShell, ...)
			}
		}
		// layout：切换子工作台要用 ctx.layout.selectPanel(id)。
		// 它是 @deepseek-ai/dsh-client-ui-layout 提供的服务，
		// 不写进 inject 就拿不到（插件管理器的 inject 里也有它）。
		const inject = ['slots', 'remote', 'remote.session', 'layout']

		function apply(ctx) {
			// main 槽位：每个子工作台注册自己的面板（切标签时用到）。
			APPS.forEach((app) => {
				ctx.slots.inject('main', () => ctx.slots.register(
					{ name: 'main', key: app.key, label: app.label }, makeApp(app, ctx)))
			})
			// 侧边栏：**只注册一个入口**。
			// DSH 的 sidebar.panellist 是平级列表，没有父子层级字段，
			// 注册三个图标就是三个并列项。要「一个工作台、三个子面板」，
			// 只能在这里收成一个，内部用顶部标签切。
			// id 用 gzh —— 那是默认落地的子应用，点图标先进公众号台。
			ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
				{ name: 'sidebar.panellist', id: 'gzh', label: APP_GROUP.label, order: 100 },
				Icon(APP_GROUP)))
		}

		return { name: 'dsh-moyu-workbench', inject, apply }
	}
})
