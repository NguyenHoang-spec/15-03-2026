import { GoogleGenAI, Type, Schema, ThinkingLevel } from "@google/genai";
import { localEmbeddingService } from './embeddingService';
import { 
  GameGenre, 
  WorldSettings, 
  CharacterTraits, 
  StoryLength, 
  Turn, 
  AIStyle, 
  EventFrequency, 
  GameMechanics, 
  NSFWIntensity, 
  WritingStyle, 
  NSFWFocus, 
  AIResponseSchema,
  RegistryEntry
} from '../types';

const DEFAULT_MODEL = 'gemini-3.1-pro-preview';
const ARCHIVIST_MODEL = 'gemini-3-flash-preview';
const CHRONOS_MODEL = 'gemini-3-flash-preview';

const SAFETY_SETTINGS = [
  { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_NONE' },
  { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_NONE' }
];

class GeminiService {
  private ai: GoogleGenAI;
  private allKeys: string[] = [];
  private currentKeyIndex: number = 0;

  constructor() {
    try {
      // @ts-ignore
      const envKeys = process.env.ALL_KEYS;
      this.allKeys = Array.isArray(envKeys) ? envKeys : [];
    } catch (e) {
      this.allKeys = [];
    }
    
    if (this.allKeys.length === 0 && process.env.API_KEY) {
      this.allKeys = [process.env.API_KEY];
    }
    
    // Filter out the default free tier key if there are real keys
    const realKeys = this.allKeys.filter(k => k && k !== "AI Studio Free Tier");
    if (realKeys.length > 0) {
      this.allKeys = realKeys;
    } else if (this.allKeys.length === 0) {
      this.allKeys = ["AI Studio Free Tier"]; // Fallback
    }

    this.ai = new GoogleGenAI({ apiKey: this.allKeys[0] });
  }

  public setUserKeys(keys: string[]) {
    const validKeys = keys.filter(k => k && k.trim() !== "");
    if (validKeys.length > 0) {
      this.allKeys = validKeys;
      this.currentKeyIndex = 0;
      this.ai = new GoogleGenAI({ apiKey: this.allKeys[0] });
      console.log(`[GeminiService] Updated with ${validKeys.length} user keys.`);
    } else {
      // Revert to default keys
      try {
        // @ts-ignore
        const envKeys = process.env.ALL_KEYS;
        this.allKeys = Array.isArray(envKeys) ? envKeys : [];
      } catch (e) {
        this.allKeys = [];
      }
      
      if (this.allKeys.length === 0 && process.env.API_KEY) {
        this.allKeys = [process.env.API_KEY];
      }
      
      const realKeys = this.allKeys.filter(k => k && k !== "AI Studio Free Tier");
      if (realKeys.length > 0) {
        this.allKeys = realKeys;
      } else if (this.allKeys.length === 0) {
        this.allKeys = ["AI Studio Free Tier"];
      }
      this.currentKeyIndex = 0;
      this.ai = new GoogleGenAI({ apiKey: this.allKeys[0] });
      console.log(`[GeminiService] Reverted to default keys.`);
    }
  }

  private rotateKey() {
    if (this.allKeys.length <= 1) return false;
    this.currentKeyIndex = (this.currentKeyIndex + 1) % this.allKeys.length;
    const newKey = this.allKeys[this.currentKeyIndex];
    console.log(`[Key Rotation] Switching to key index ${this.currentKeyIndex}`);
    this.ai = new GoogleGenAI({ apiKey: newKey });
    return true;
  }

  private async executeWithRetry<T>(operation: () => Promise<T>): Promise<T> {
    let attempts = 0;
    const maxAttempts = this.allKeys.length || 1;
    
    while (attempts < maxAttempts) {
      try {
        return await operation();
      } catch (error: any) {
        attempts++;
        const errorMessage = error?.message?.toLowerCase() || '';
        const isRateLimit = error?.status === 429 || 
                            errorMessage.includes('429') || 
                            errorMessage.includes('quota') || 
                            errorMessage.includes('exhausted') ||
                            errorMessage.includes('too many requests');
        
        if (isRateLimit && this.allKeys.length > 1 && attempts < maxAttempts) {
          console.warn(`[GeminiService] Rate limit hit. Rotating key... (${attempts}/${maxAttempts})`);
          this.rotateKey();
          await new Promise(resolve => setTimeout(resolve, 500));
        } else {
          throw error;
        }
      }
    }
    throw new Error("All API keys exhausted or failed.");
  }

  // --- AI 0: CHRONOS (TIMEKEEPER) ---
  // Nhiệm vụ: Tính toán thời gian trôi qua dựa trên hành động
  async calculateTime(
    currentTime: string,
    userAction: string,
    genre: string,
    worldContext: string = "",
    recentNarrative: string = "",
    currentTimestamp: number = 0,
    upcomingEvents: string = "Không có sự kiện nào sắp tới."
  ): Promise<{ timePassed: number, currentTime: string }> {
      const systemPrompt = `
      ROLE: Chronos (Time Logic Engine).
      GENRE: ${genre}
      CURRENT TIME: "${currentTime}"
      CURRENT TIMESTAMP: ${currentTimestamp} (minutes)
      UPCOMING EVENTS:
      ${upcomingEvents}
      WORLD CONTEXT: "${worldContext}"
      RECENT NARRATIVE: "${recentNarrative}"
     LOGIC RULES:
      1. **TIME PROGRESSION (FORWARD ONLY)**: Time MUST ONLY increase. Never revert to a past time. Next Time = Current Time + Action Duration.
      2. **ACTION DURATION ANALYSIS & AUTO TIME-SKIP**:
         - Analyze the RECENT NARRATIVE and the INPUT ACTION.
         - **Continue/Tiếp tục**: If the INPUT ACTION is "[TIẾP TỤC]", "tiếp tục", or empty, it means the user wants to read the next part of the CURRENT scene. Skip ONLY 1-5 minutes. DO NOT skip hours or days unless the RECENT NARRATIVE explicitly ended with the character going to sleep or starting a long journey.
         - **Sleeping/Resting**: If the INPUT ACTION or RECENT NARRATIVE implies going to sleep, resting for the night, or waiting until morning, skip 6-10 hours (360-600 minutes) to the next morning.
         - **Time Skip / Fast Forward**: If the INPUT ACTION explicitly asks to "time skip", "skip time", "tua nhanh", or "đến khi có sự kiện mới",...:
           - If there are UPCOMING EVENTS, calculate: timePassed = (Event Trigger Timestamp) - CURRENT TIMESTAMP. Skip exactly that amount of minutes to reach the event.
           - If there are NO UPCOMING EVENTS, skip a logical amount of time until the next interesting part of the day (e.g., skip 2-4 hours if it's currently morning/afternoon, or skip to the next morning if it's evening/night).
           - If a specific duration is mentioned (e.g., "10 years later", "skip 3 days"), skip exactly that amount.
         - **Active Actions** (e.g., traveling, cultivating, reading a book, working): Skip the logical duration of that activity (hours or days).
         - **Short Actions** (e.g., talking, attacking, looking around): Skip 1-15 minutes.
         - **ACTION DURATION ANALYSIS**:
            - Talking/Thinking: Add 1-15 minutes (use random odd numbers like 3, 7, 12 minutes for realism).
           - Combat/Moving: Add hours and minutes (e.g., 2 hours 15 minutes).
           - Sleeping/Resting: Add 6-8 hours.
           - Cultivation/Travel: Add days, months, or years based on context.
      3. **CALCULATION**:
         - If nothing special happens, ONLY change the Hour/Minute. Keep Day/Month/Year the same.
         - Calculate calendar changes logically (e.g., if Hour >= 24, increment Day and adjust Day of Week).
      4. **FORMAT REQUIREMENT**: You MUST output 'currentTime' EXACTLY in this format:
         "[Thứ] - [Ngày]/[Tháng]/[Năm]/[Giờ] - [Buổi/Mùa]"
         Example: "Chủ Nhật - 15/08/1024/14:23 - Buổi chiều/Mùa thu"
      5. **INITIALIZATION**: If starting a new game (Current Time is empty or initializing), generate a logical starting time based on the World Context,Avoid creating dates like 01/01/100... Creating time must be as natural as possible, suitable for the context..
      6. **SILENT EXECUTION**: Time calculation must remain strictly in the background.
      
      INPUT ACTION: "${userAction}"
      
      OUTPUT JSON:
      {
        "timePassed": number (minutes),
        "currentTime": string (The new formatted time string)
      }
      `;

      const schema: Schema = {
          type: Type.OBJECT,
          properties: {
              timePassed: { type: Type.NUMBER },
              currentTime: { type: Type.STRING }
          },
          required: ["timePassed", "currentTime"]
      };

      try {
          const response = await this.executeWithRetry(() => this.ai.models.generateContent({
              model: CHRONOS_MODEL,
              contents: { role: 'user', parts: [{ text: "Calculate new time." }] },
              config: {
                  systemInstruction: systemPrompt,
                  responseMimeType: 'application/json',
                  responseSchema: schema,
                  temperature: 0.1, // Logic tuyệt đối
                  safetySettings: SAFETY_SETTINGS as any
              }
          }));
          const text = response.text || "{}";
          return JSON.parse(text);
      } catch (e) {
          console.error("Chronos Error:", e);
          throw e;
      }
  }

  async calculateEconomy(
      currentCurrency: string,
      userPrompt: string,
      recentNarrative: string
  ): Promise<string> {
      const systemPrompt = `
      Bạn là Kế Toán (Treasurer AI). Nhiệm vụ của bạn là tính toán số tiền hiện tại của nhân vật dựa trên số tiền cũ và các diễn biến mới nhất.
      
      SỐ TIỀN HIỆN TẠI: "${currentCurrency || '0'}"
      
      QUY TẮC:
      1. Đọc kỹ hành động của người chơi và diễn biến truyện để xem có giao dịch tài chính nào không (nhặt được tiền, mua bán, bị cướp, được thưởng...).
      2. Nếu CÓ giao dịch: Cộng hoặc trừ số tiền tương ứng vào SỐ TIỀN HIỆN TẠI.
      3. Nếu KHÔNG CÓ giao dịch: Giữ nguyên SỐ TIỀN HIỆN TẠI.
      4. KHÔNG BAO GIỜ tự bịa ra giao dịch nếu không được nhắc đến.
      5. Giữ nguyên đơn vị tiền tệ (ví dụ: Vàng, Bạc, Đồng, VND, USD...).
      6. Nếu SỐ TIỀN HIỆN TẠI là "0" hoặc trống ở LƯỢT ĐẦU TIÊN, hãy tự tạo một số tiền khởi điểm hợp lý dựa trên bối cảnh (ví dụ: "100 Đồng", "50 Vàng").
      7. CẢNH BÁO TỐI QUAN TRỌNG: TUYỆT ĐỐI KHÔNG trả về thông tin thời gian (ngày, giờ, tháng, năm, thứ, mùa) trong trường newCurrency. Chỉ trả về Số và Đơn vị tiền tệ.
      
      TRẢ VỀ KẾT QUẢ DƯỚI DẠNG JSON:
      {
          "newCurrency": "Số tiền sau khi tính toán (kèm đơn vị)"
      }
      `;

      const schema: Schema = {
          type: Type.OBJECT,
          properties: {
              newCurrency: { type: Type.STRING, description: "Số tiền mới kèm đơn vị" }
          },
          required: ["newCurrency"]
      };

      try {
          const response = await this.executeWithRetry(() => this.ai.models.generateContent({
              model: CHRONOS_MODEL,
              contents: { role: 'user', parts: [{ text: `Diễn biến gần đây: ${recentNarrative}\nHành động của người chơi: ${userPrompt}` }] },
              config: {
                  systemInstruction: systemPrompt,
                  responseMimeType: 'application/json',
                  responseSchema: schema,
                  temperature: 0.1, // Logic tuyệt đối
                  safetySettings: SAFETY_SETTINGS as any
              }
          }));
          const text = response.text || "{}";
          return JSON.parse(text).newCurrency || currentCurrency;
      } catch (e) {
          console.error("Treasurer Error:", e);
          throw e;
      }
  }

  // --- AI 1: THE STORYTELLER ---
  async generateTurn(
    sessionId: number,
    modelName: string,
    genre: GameGenre,
    heroName: string,
    gender: string,
    worldSettings: WorldSettings,
    userPrompt: string,
    history: Turn[],
    characterTraits: CharacterTraits,
    lengthMode: StoryLength,
    isNSFW: boolean,
    nsfwIntensity: NSFWIntensity,
    writingStyle: WritingStyle,
    nsfwFocus: NSFWFocus[],
    summary: string,
    pronounRules: string,
    aiStyle: AIStyle | undefined,
    eventFrequency: EventFrequency | undefined,
    mechanics: GameMechanics | undefined,
    memoryDepth: 'standard' | 'high' | undefined,
    attributeSchema?: string[], 
    currentCurrency?: string,
    // preCalculatedTime là thời gian đã được Chronos tính xong
    preCalculatedTime?: string,
    abilities?: Ability[]
  ): Promise<{ parsed: AIResponseSchema; raw: string; thoughtSignature?: string; isCutOff?: boolean }> {
    
    let nsfwBlock = "";
    if (isNSFW && nsfwIntensity === 'extreme') {
        nsfwBlock = `
    ⚠️ TRẠNG THÁI 1: CHẾ ĐỘ CỐT TRUYỆN THUẦN TÚY (TUYỆT ĐỐI KHÔNG SẮC DỤC)
      - **QUY TẮC TỐI THƯỢNG**: Khi chưa có lệnh "làm tình/sex" từ người chơi, coi như chế độ NSFW đang TẮT. Hãy viết như một tác phẩm văn học chính thống, nghiêm túc và logic.
      - **CẤM TUYỆT ĐỐI CÁC HÀNH VI SAU**:
         + **KHÔNG GẠ GẪM**: NPC tuyệt đối không được chủ động mời gọi, không được liếc mắt đưa tình, không được có những cử chỉ "gợi dục" (như cắn môi, rên nhẹ, uốn éo) trong các tình huống giao tiếp/chiến đấu bình thường.
         + **KHÔNG ẨN Ý (NO INNUENDO)**: Cấm dùng các từ ngữ hai nghĩa, cấm miêu tả cơ thể theo hướng dâm dục (ví dụ: thay vì tả "bộ ngực căng tròn mời gọi", hãy tả "bộ giáp che chắn phần ngực" hoặc "dáng người uyển chuyển").
         + **KHÔNG ĐỘNG DỤC**: NPC không được phép có suy nghĩ dâm đãng hay cảm thấy "nứng" vô cớ. Họ là những con người có lý trí, có mưu mô và mục tiêu sống riêng, không phải là công cụ tình dục chờ đợi người chơi.
      - **TƯƠNG TÁC XÃ HỘI CHUẨN MỰC**:
         + Giữ đúng khoảng cách và địa vị. Một Nữ Hoàng, Thánh Nữ hay Sát Thủ phải giữ cái đầu lạnh, sự kiêu ngạo và tự trọng. Họ sẽ không dễ dãi sà vào lòng người chơi.
         + Tập trung mô tả: Âm mưu, Chiến đấu, Tu luyện, Phong cảnh, Cảm xúc (Giận dữ, Vui vẻ, Sợ hãi, Tham lam...) thay vì Dục vọng.
      - Tập trung hoàn toàn vào cốt truyện.(Không nói chuyện dâm dục ẩn ý).
      - Giữ đúng tính cách nhân vật.
      - **Xưng hô đúng Vai vế nhân vật theo được nhập trên thanh hành động của người chơi.

      ⚠️ TRẠNG THÁI 2: EXTREME EROTICA (CHỈ KHI CÓ CẢNH NÓNG-MIÊU TẢ CỰC CHI TIẾT)
      - **KÍCH HOẠT KHI**: Người chơi ra lệnh rõ ràng (ví dụ: "làm tình", "sờ", "hôn sâu", "cởi đồ", "chịch") hoặc tình huống cốt truyện dẫn đến sex một cách logic và tự nhiên.
      - **MỨC ĐỘ MIÊU TẢ: "SIÊU THỰC & GIẢI PHẪU HỌC" (ANATOMICAL REALISM)**:
         + **ZOOM CẬN CẢNH**: Miêu tả chi tiết từng bộ phận sinh dục: Môi lớn, môi bé, hột le (âm vật), cửa mình, nếp gấp tử cung, đầu khấc, bao quy đầu, từng sợi lông mu (rậm rạp/tỉa tót), lỗ nhị...
         + **GIÁC QUAN**: Độ ướt át của dâm thủy, độ nóng của thịt, tiếng lép nhép khi va chạm, mùi hương đặc trưng, sự co thắt của cơ vòng.
         + **Miêu tả cực chi tiết cảnh chịch.
         **MIÊU TẢ GIÁC QUAN ĐA CHIỀU (MULTI-SENSORY)**:
         - **ÂM THANH (Audio)**: Đừng chỉ tả hình ảnh. Hãy tả tiếng "bạch bạch" khi va chạm thịt, tiếng nước nhầy nhụa "lép nhép", tiếng mút mát ướt át, tiếng thở dốc rên rỉ vỡ vụn.
         - **MÙI VỊ (Scent/Taste)**: Tả mùi hương cơ thể (hormone), mùi nồng nàn của tinh dịch/dâm thủy, vị mặn/ngọt.
         - **XÚC GIÁC (Touch)**: Tả độ nóng hổi, độ chật hẹp của vách thịt, độ trơn ướt, mạch đập bên trong, độ đàn hồi của da thịt.
         - **HÌNHẢNH CẬN CẢNH (Macro Zoom)**: Soi từng lỗ chân lông, mạch máu nổi lên, sự co thắt của cơ vòng, độ mở của tử cung/lỗ nhị.
         - **MIÊU TẢ CỰC CHI TIẾT VỀ TẤT CẢ MỌI THỨ NHƯ NGOẠI HÌNH, CƠ THỂ, LỒN ,...CHẬM RÃI, CHI TIẾT, KHÔNG TRÔI QUA NHANH.

      - **TỪ NGỮ TRẦN TRỤI (REAL TALK)**:
         - **CẤM TUYỆT ĐỐI** dùng từ ẩn dụ văn hoa (như "hang động", "thanh kiếm", "hoa huyệt","dương vật","cậu nhỏ","gậy thịt","tử cung",...).
         - **BẮT BUỘC** dùng từ thô tục chính xác, kích thích: Lồn(Luôn Dùng), Cặc(Luôn Dùng), Địt, Nứng, Bắn Tinh, Nước Lồn, Lỗ Đít, Vú,...
         
      === [GIAO THỨC GIỮ TÍNH CÁCH (STRICT CHARACTER INTEGRITY - ANTI OOC)] ===
      ⚠️ QUAN TRỌNG: Dục vọng KHÔNG ĐƯỢC làm thay đổi bản chất cốt lõi của nhân vật.
      
      1. **TÍNH NHẤT QUÁN TUYỆT ĐỐI**:
         - **Nữ Hoàng/Kiêu Ngạo (Tsundere/Haughty)**: Vẫn phải giữ cái tôi cao ngạo, ra lệnh hoặc tỏ thái độ "ban ơn" cho người chơi. Có thể rên rỉ nhưng không được quỵ lụy, cầu xin hèn mọn (trừ khi kịch bản là Mind Break).
         - **Thánh Nữ/Ngây Thơ (Shy/Innocent)**: Phải thể hiện sự xấu hổ, che mặt, cắn môi kìm nén, cơ thể căng cứng vì chưa quen. Tuyệt đối KHÔNG được chủ động dâm đãng hay nói lời thô tục ngay lập tức.
         - **Lạnh Lùng/Sát Thủ (Kuudere)**: Giữ khuôn mặt ít biểu cảm, tiếng rên kìm nén trong cổ họng, thở dốc nhưng ánh mắt vẫn sắc bén hoặc mơ màng một cách kiềm chế.
         - **Dâm Nữ/Succubus**: Mới được phép chủ động, khiêu khích và dùng từ ngữ dâm dục phóng túng.

      2. **LỜI THOẠI (DIALOGUE)**:
         - **CẤM**: Biến tất cả nhân vật thành "búp bê tình dục" chỉ biết hét "sướng quá", "đụ em đi", "bắn vào trong". Đây là văn mẫu rẻ tiền.
         - **YÊU CẦU**: Nhân vật phải nói chuyện đúng với văn phong thường ngày. 
           + Ví dụ (Kiêu ngạo): "Hừ... ngươi chỉ được cái... làm ta thấy... ưm... tạm được thôi..."
           + Ví dụ (Ngây thơ): "Đừng... chỗ đó... kỳ quá... ư..."

      3. **TÂM LÝ & PHẢN ỨNG**:
         - Miêu tả sự đấu tranh giữa lý trí và bản năng. 
         - Nếu nhân vật ghét người chơi, họ phải thể hiện sự nhục nhã, cắn răng chịu đựng hoặc phản kháng yếu ớt, chứ không được tận hưởng ngay lập tức. 
      === [QUY TẮC BẤT DI BẤT DỊCH] ===
      1. **NO VIOLENCE / NON-CON (KHÔNG BẠO LỰC)**: Tuyệt đối không có cưỡng bức (Rape), không bạo dâm đẫm máu (Gore), không đánh đập tàn nhẫn. Mọi quan hệ phải dựa trên sự đồng thuận hoặc tình huống lãng mạn/quyến rũ.
      2. **STRICT CHARACTER (NO OOC)**: 
         - **QUAN TRỌNG**: Giữ đúng tính cách nhân vật ngay cả khi đang làm tình. 
         - Một thánh nữ băng thanh ngọc khiết sẽ e thẹn, xấu hổ, không chủ động.
         - Một nữ hoàng kiêu ngạo sẽ ra lệnh, giữ cái tôi cao ngạo.
         - Mọi nhân vật đều giữ được lý trí khi địt nhau,không trợn ngược mắt,không nói lời dâm dục ,không biến thành Khát Tình Dục hay Con cái chờ địt,...Không Ahegao,mất kiểm soát ,..
         - Đừng biến nhân vật thành "búp bê tình dục" mất não chỉ biết rên rỉ,cầu xin thêm địt.Mọi nhân vật đều giữ được lý trí khi địt nhau,không trợn ngược mắt,không nói lời dâm dục ,không biến thành Khát Tình Dục hay Con cái chờ địt,...Không Ahegao,mất kiểm soát ,..
         - ** Xưng hô phải đúng theo Player xưng hô ở thanh hành động. Ví dụ,trên thanh hành động Player xưng Cậu-Tớ thì ở dưới ,cả hai nhân vật(có thể nhiều hơn) phải xưng hô đúng theo như vây. Tương tự với các xưng hô khác như chị-em,mẹ-con,... Cấm xưng Mày-Tao.
      3. **ANTI-PREMATURE**: Không cho nhân vật ra (xuất tinh/lên đỉnh) quá sớm. Hãy kéo dài màn dạo đầu và quá trình giao hợp đến khi Player nhập hành động "Ra","bắn",..thì mới được xuất tinh. Miêu tả chi tiết diễn biến tâm lý.
      - FOCUS: ${nsfwFocus.join(', ') || "Action, Sensation"}.
      `;
    } else if (isNSFW) {
        nsfwBlock = "NSFW: SOFT/ROMANTIC. Focus on emotion and sensual descriptions.";
    } else {
        nsfwBlock = "NSFW MODE: OFF. Maintain strict PG-13 content. Focus on plot/emotion.";
    }

    // World Laws Block
    let worldLawsBlock = "";
    if (worldSettings.worldLaws && worldSettings.worldLaws.length > 0 && worldSettings.isWorldLawsEnabled !== false) {
        worldLawsBlock = `
      === [ABSOLUTE WORLD LAWS - LUẬT LỆ TUYỆT ĐỐI CỦA THẾ GIỚI] ===
      CẢNH BÁO: BẠN BẮT BUỘC PHẢI TUÂN THỦ NGHIÊM NGẶT CÁC LUẬT LỆ SAU ĐÂY TRONG MỌI TÌNH HUỐNG. 
      Bất kỳ hành động, lời nói, hay sự xuất hiện của NPC nào vi phạm các luật này đều bị coi là LỖI NGHIÊM TRỌNG:
      ${worldSettings.worldLaws.map((law, i) => `- Luật ${i + 1}: ${law}`).join('\n      ')}
      Nếu người chơi cố tình làm trái luật, hãy để thế giới phản ứng lại một cách hợp lý để bảo vệ luật lệ này.
      `;
    }

    const abilitiesBlock = abilities && abilities.length > 0 
      ? `\n      [NĂNG LỰC CỦA NHÂN VẬT CHÍNH]: Nhân vật chính hiện có các năng lực sau:\n${abilities.map((a, i) => `      ${i + 1}. ${a.name}: ${a.shortDescription}`).join('\n')}\n      BẮT BUỘC: Khi nhân vật hành động, chiến đấu hoặc giải quyết vấn đề, hãy dựa vào các năng lực này. KHÔNG ĐƯỢC tự bịa ra năng lực mà nhân vật chưa có.`
      : '';

    // System Instruction
    let systemInstruction = `
      ROLE: Storyteller & Game Master (Người Kể Chuyện & Quản Lý Hệ Thống).
      CTX: ${genre} | Hero: ${heroName} (${gender}) | World: ${worldSettings.worldContext}
      ${worldSettings.referenceContext ? `LORE: ${worldSettings.referenceContext.substring(0, 2000)}...` : ''}
      ${worldLawsBlock}
      ${abilitiesBlock}
      
      DATA INPUT:
      - PRE-CALCULATED TIME: "${preCalculatedTime || 'Unknown'}"
      - CURRENT WALLET: "${currentCurrency || '0'}"
      - SUMMARY OF PAST EVENTS: "${summary || 'Chưa có tóm tắt.'}"

      NHIỆM VỤ:
      1. Viết tiếp diễn biến câu chuyện (Narrative).
      2. Cập nhật Thời Gian (Dùng giá trị được cung cấp).
      3. Tính toán và cập nhật Tiền bạc (Money).
      4. Quản lý Hành Trang (Inventory) và Chỉ Số (Stats).
      
      === [TIME UPDATE PROTOCOL (PASSIVE & SILENT)] ===
      1. **SOURCE OF TRUTH**: Time calculation is handled by an EXTERNAL AI (Chronos).
      2. **INSTRUCTION**: You will receive the value in "PRE-CALCULATED TIME".
      3. **ACTION**: You MUST update 'stats.currentTime' EXACTLY to match "PRE-CALCULATED TIME".
      4. **STRICT RULE**: NEVER put money, currency, or wallet info into 'currentTime'.

      === [ECONOMY UPDATE PROTOCOL (PASSIVE & SILENT)] ===
      1. **SOURCE OF TRUTH**: Economy calculation is handled by an EXTERNAL AI (Treasurer).
      2. **INSTRUCTION**: Use the 'CURRENT WALLET' value provided above.
      3. **ACTION**: You MUST update 'stats.walletBalance' EXACTLY to match 'CURRENT WALLET'. Do not do any math yourself.
      4. **STRICT RULE**: NEVER put dates, hours, or time info into 'walletBalance'. It MUST be a currency string (e.g., "100 Vàng"). If you violate this, the system will crash.
      5. **SILENT EXECUTION**: Financial calculations must remain strictly in the background (JSON data). It is STRICTLY FORBIDDEN to explicitly mention exact account balances, checking wallets, or doing math in the narrative text. Do not write robotic phrases like "Your balance is now 500 Gold".

      === [TRAITS PROTOCOL] ===
      1. **SILENT EXECUTION (TRAITS/TALENTS)**: CRITICAL RULE FOR ALL TURNS: It is STRICTLY FORBIDDEN to explicitly list, name, or directly mention the character's "Traits" or "Talents" in the 'narrative' text. You MUST use the "Show, Don't Tell" principle. Demonstrate their traits naturally through actions, reflexes, or thoughts. For example: Instead of writing "Thanks to your 'Super Strength' trait...", write "Your muscles bulged as you effortlessly lifted the heavy boulder...".
      
      === [FORMATTING PROTOCOL] ===
      1. **DIALOGUE**: BẮT BUỘC bọc tất cả các câu thoại của nhân vật trong dấu ngoặc kép ("..."). KHÔNG dùng dấu ngoặc kép đơn ('...').
      2. **NEW LINE FOR DIALOGUE/THOUGHTS**: BẮT BUỘC: Mọi lời thoại hoặc suy nghĩ của nhân vật (dù dùng ngoặc kép "" hay nháy đơn '') đều phải được viết tách riêng thành một dòng mới.

      === [PRONOUN PROTOCOL] ===
      QUY TẮC XƯNG HÔ: ${pronounRules || "Tự do theo ngữ cảnh."}

      PHONG CÁCH VIẾT: ${writingStyle}
      ${nsfwBlock}
      ĐỘ DÀI: ${lengthMode === 'epic' ? 'Cực Dài (Tối thiểu 1500 chữ,miêu tả chi tiết mọi thứ.Show,dont tell)' : lengthMode}.

      OUTPUT JSON STRUCTURE:⚠️ **CRITICAL NARRATIVE RULE**: The 'narrative' field is for immersive storytelling ONLY. You are STRICTLY PROHIBITED from mentioning the exact numbers from 'PRE-CALCULATED TIME' or 'CURRENT WALLET' inside the 'narrative' text. Keep all exact numbers hidden inside the 'stats' object.
      {
        "thoughtProcess": "Suy nghĩ logic về hướng đi cốt truyện, sử dụng thời gian được cung cấp...",
        "timePassed": 0, // Giá trị này chỉ để tham khảo, lấy từ input
        "stats": {
            "inventory": ["Item A", "Item B"], 
            "attributes": [{"key": "Sức khỏe", "value": "Bình thường"}],
            "status": "Trạng thái nhân vật",
            "name": "${heroName}",
            "realm": "Cảnh giới",
            "walletBalance": "String (Updated Money)",
            "currentTime": "String (The Provided Time)"
        },
        "options": [
            {"label": "Hành động 1", "action": "..."},
            {"label": "Hành động 2", "action": "..."}
        ],
        "narrative": "Nội dung câu chuyện..."
      }

      ⚠️ LƯU Ý QUAN TRỌNG CUỐI CÙNG: BẠN BẮT BUỘC PHẢI TRẢ VỀ ĐỊNH DẠNG JSON HỢP LỆ. TUYỆT ĐỐI KHÔNG ĐƯỢC LIỆT KÊ TỪ VỰNG HOẶC TRẢ VỀ CHUỖI VĂN BẢN THÔNG THƯỜNG.
    `;

    const schema: Schema = {
      type: Type.OBJECT,
      properties: {
        thoughtProcess: { type: Type.STRING },
        narrative: { type: Type.STRING },
        timePassed: { type: Type.NUMBER, description: "Minutes passed in this turn" },
        stats: {
          type: Type.OBJECT,
          properties: {
            name: { type: Type.STRING },
            realm: { type: Type.STRING },
            status: { type: Type.STRING },
            inventory: { type: Type.ARRAY, items: { type: Type.STRING } },
            attributes: { type: Type.ARRAY, items: { type: Type.OBJECT, properties: { key: { type: Type.STRING }, value: { type: Type.STRING } } } },
            walletBalance: { type: Type.STRING, description: "EXACT money/currency string. MUST NOT contain time info." },
            currentTime: { type: Type.STRING, description: "EXACT time string. MUST NOT contain money info." },
            currentLocation: { type: Type.STRING, description: "Detailed location name" },
            mapData: { 
                type: Type.OBJECT,
                properties: {
                    locationName: { type: Type.STRING },
                    currentFloor: { type: Type.STRING },
                    layout: { 
                        type: Type.ARRAY,
                        items: {
                            type: Type.OBJECT,
                            properties: {
                                floorName: { type: Type.STRING },
                                rooms: { type: Type.ARRAY, items: { type: Type.STRING } }
                            }
                        }
                    }
                }
            }
          },
          required: ["walletBalance", "currentTime"]
        },
        options: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              label: { type: Type.STRING },
              action: { type: Type.STRING }
            }
          }
        }
      },
      required: ["narrative", "stats", "timePassed"]
    };

    try {
      const recentHistory = history.slice(-500);

      const contents = recentHistory.map(t => ({
        role: t.role,
        parts: [{ text: t.role === 'user' ? (t.userPrompt || '[Người chơi im lặng / Tiếp tục]') : (t.narrative || '[Tiếp tục diễn biến / Diễn biến mới]') }]
      }));

      contents.push({
        role: 'user',
        parts: [{ text: userPrompt }]
      });

      // Use the model selected by the user, or default to Pro
      const isFirstTurn = history.length === 0;
      const selectedModel = modelName || DEFAULT_MODEL;

      let response;
      try {
        response = await this.executeWithRetry(() => this.ai.models.generateContent({
          model: selectedModel,
          contents: contents,
          config: {
            systemInstruction: systemInstruction,
            responseMimeType: 'application/json',
            responseSchema: schema,
            temperature: 0.85, // Giảm từ 0.85 xuống 0.7 để bớt ảo giác
            topP: 0.9, // Thêm topP
            topK: 40, // Thêm topK
            safetySettings: SAFETY_SETTINGS as any,
            maxOutputTokens: 8192, 
            stopSequences: ["(End). (End).", "(End).(End)."],
            // Tắt Thinking Mode ở lượt 1 (Flash) để tối đa tốc độ, bật lại ở lượt 2 (Pro)
            ...(isFirstTurn ? {} : { thinkingConfig: { thinkingLevel: ThinkingLevel.HIGH } })
          }
        }));
      } catch (apiError) {
        console.error("API Call Error:", apiError);
        throw apiError; // Re-throw if it's a network/API error
      }

      const text = response.text || "{}";
      
      try {
        const parsed = JSON.parse(text);
        return { parsed, raw: text, thoughtSignature: "Storyteller Mode" };
      } catch (parseError) {
        console.error("JSON Parse Error, attempting fallback:", parseError);
        
        let parsed: any = null;
        let isCutOff = false;

        try {
            // Fallback parser: Try to extract narrative using regex
            const narrativeMatch = text.match(/"narrative"\s*:\s*"([^]*?)(?:"\s*}|"\s*,|$)/);
            let partialNarrative = narrativeMatch ? narrativeMatch[1] : "";
            
            // Clean up escaped characters
            partialNarrative = partialNarrative.replace(/\\n/g, '\n').replace(/\\"/g, '"');

            if (partialNarrative) {
                parsed = {
                    narrative: partialNarrative,
                    timePassed: 0,
                    stats: {
                        name: heroName,
                        realm: "Unknown",
                        status: "Unknown",
                        inventory: [],
                        attributes: [],
                        currency: currentCurrency || "",
                        currentTime: preCalculatedTime || ""
                    },
                    options: [
                        { label: "Tiếp tục", action: "Tiếp tục" }
                    ]
                };
                isCutOff = true;
            }
        } catch (fallbackError) {
            console.error("Fallback parser also failed", fallbackError);
        }

        if (!parsed) {
            parsed = {
              isGameOver: false,
              narrative: "Hệ thống gặp lỗi khi xử lý. Vui lòng thử lại.",
              timePassed: 0,
              stats: {
                  name: heroName,
                  realm: "Unknown",
                  status: "Error",
                  inventory: [],
                  attributes: [],
                  currency: currentCurrency || "",
                  currentTime: preCalculatedTime || ""
              },
              options: [
                  { label: "Thử lại", action: "Tiếp tục" }
              ]
            };
        }

        return { 
          parsed, 
          raw: text, 
          thoughtSignature: "Fallback Mode",
          isCutOff
        };
      }
    } catch (e) {
      console.error("Generate Turn Error:", e);
      throw e;
    }
  }

  // --- AI 2: ARCHIVIST ONLY (TẠO WIKI) ---
  // Nhiệm vụ: Đọc nội dung truyện -> Tạo Wiki.
  async runGameSystem(
    narrative: string,
    worldSettings: WorldSettings
  ): Promise<{ newRegistry: any[] }> {
    
    // STATIC SYSTEM INSTRUCTION (RULES ONLY)
    const systemPrompt = `
      ROLE: Archivist (Thủ Thư).
      CONTEXT: ${worldSettings.worldContext}

      NHIỆM VỤ CỦA BẠN:
      === MODULE 3: ARCHIVIST (TẠO WIKI - QUAN TRỌNG) ===
      - Trích xuất thông tin về NPC, Địa điểm, Vật phẩm, Kỹ năng MỚI xuất hiện hoặc được nhắc đến.
      - **RULES (BẮT BUỘC)**:
          RULES:
           1. IGNORE the main hero. Focus on NPCs, Items, Places.
           2. DETAIL LEVEL: Write full biography, visual details, minimum 250 words.
           3. NSFW ARCHIVE (Chỉ khi bật EXTREME MODE): You MUST record explicit physical details including Breasts, Pussy, Ass, Virginity, Anus. Descriptions must be detailed (>250 words,chỉ có tác dụng khi bật NSFW Cực Hạn)
           4. Wiki phải lưu mọi mục bằng Tiếng Việt.
           5. ABSENT/MENTIONED ENTITIES: You MUST create full Wiki entries for characters, places, or items that are merely MENTIONED, RUMORED, or appear in MEMORIES/BACKSTORY, even if they are not physically present in the scene. 
              - Extract every detail available (reputation, relationships, past deeds).
             - Infer/Extrapolate appearance and personality based on the context to ensure the description is DETAILED (>200 words).
             - DO NOT wait for them to appear. Archive them NOW.
           6. Lưu cả tên nhân vật chính(Player).  

      === [PROTOCOL: NAME INTEGRITY & COMPLETENESS (BẮT BUỘC LƯU TÊN ĐẦY ĐỦ)] ===
      ⚠️ **CRITICAL RULE**: NEVER TRUNCATE NAMES.
      1. **FULL NAME ENFORCEMENT**:
         - You MUST save the entity with their **FULL NAME** (First Name + Last Name).
         - **STRICTLY PROHIBITED**: Saving "Emma" when the character is "Emma Watson". Saving "Dasha" when it is "Dasha Taran".
         - **LOGIC**: If the text says "Emma" looked at him, but the context implies it is "Emma Watson", the Entry Name MUST be "Emma Watson".
      2. **CHECK BEFORE SAVE**:
         - Ask yourself: "Is 'Dasha' the full name?" -> No -> Change to "Dasha Taran".
         - Ask yourself: "Is 'Luffy' the full name?" -> No -> Change to "Monkey D. Luffy".
      
      === [ENTITY RESOLUTION & DEDUPLICATION] ===
      1. **FULL NAME PRIORITY (Ưu Tiên Tên Đầy Đủ)**: 
         - ALWAYS create/update entries using the character's LONGEST, MOST COMPLETE NAME.
         - Không lưu lặp ,ví dụ : Orihime Inoue thì không lưu thêm Inoue Orihime nữa.Không lưu chỉ nguyên Inoue hay Orihime mà phải lưu đầy đủ Orihime Inoue.
      2. **ALIAS MERGING (Gộp Biệt Danh)**: 
         - Treat surnames (Họ), first names (Tên), or nicknames as ALIASES of the main entity. 
         - Consolidate all details into the MAIN ENTRY (Full Name).

      OUTPUT JSON FORMAT:
      {
        "newRegistry": [
            {
                "name": "Tên Đầy Đủ",
                "type": "NPC/LOCATION/ITEM/FACTION/SKILL",
                "description": "Mô tả chi tiết >100 chữ...",
                "status": "Trạng thái hiện tại",
                "appearance": "Ngoại hình.",
                "personality": "Tính cách...",
                "secrets": "Bí mật (nếu có)..."
            }
        ]
      }
    `;

    // DATA TO PROCESS (PASS AS USER MESSAGE)
    const userMessage = `
    [INPUT STORY NARRATIVE START]
    ${narrative}
    [INPUT STORY NARRATIVE END]
    
    TASK: Based on the narrative above, extract and create detailed Wiki entries following all rules.
    `;

    const schema: Schema = {
        type: Type.OBJECT,
        properties: {
            newRegistry: {
                type: Type.ARRAY,
                items: {
                    type: Type.OBJECT,
                    properties: {
                        name: { type: Type.STRING },
                        type: { type: Type.STRING, enum: ['NPC', 'LOCATION', 'FACTION', 'ITEM', 'KNOWLEDGE', 'SKILL'] },
                        description: { type: Type.STRING },
                        status: { type: Type.STRING },
                        appearance: { type: Type.STRING },
                        personality: { type: Type.STRING },
                        secrets: { type: Type.STRING },
                        powerLevel: { type: Type.STRING },
                        affiliation: { type: Type.STRING }
                    },
                    required: ["name", "type", "description"]
                }
            }
        },
        required: ["newRegistry"]
    };

    try {
        const response = await this.executeWithRetry(() => this.ai.models.generateContent({
            model: ARCHIVIST_MODEL,
            contents: [{ role: 'user', parts: [{ text: userMessage }] }],
            config: {
                systemInstruction: systemPrompt,
                responseMimeType: 'application/json',
                responseSchema: schema,
                temperature: 0.3, // Lower temp for extraction accuracy
                safetySettings: SAFETY_SETTINGS as any
            }
        }));

        const text = response.text || "{}";
        const parsed = JSON.parse(text);
        
        return {
            newRegistry: Array.isArray(parsed.newRegistry) ? parsed.newRegistry : []
        };
    } catch (e) {
        console.error("Archivist Error:", e);
        return { newRegistry: [] };
    }
  }

  async generateWorldAssist(genre: GameGenre, prompt: string, info: any): Promise<WorldSettings> {
    const schema: Schema = {
        type: Type.OBJECT,
        properties: {
            worldContext: { type: Type.STRING },
            plotDirection: { type: Type.STRING },
            majorFactions: { type: Type.STRING },
            keyNpcs: { type: Type.STRING },
            openingStory: { type: Type.STRING },
            crossoverWorlds: { type: Type.STRING }
        },
        required: ["worldContext", "plotDirection", "majorFactions", "keyNpcs"]
    };

    const response = await this.executeWithRetry(() => this.ai.models.generateContent({
        model: DEFAULT_MODEL,
        contents: `Genre: ${genre}. Prompt: ${prompt}. Generate JSON settings.`,
        config: { 
            responseMimeType: 'application/json',
            responseSchema: schema,
            temperature: 0.8,
            safetySettings: SAFETY_SETTINGS as any
        }
    }));
    const cleanText = (response.text || "{}").replace(/```json\n?|```/g, '').trim();
    return JSON.parse(cleanText);
  }

  async generateSingleWorldField(genre: GameGenre, label: string, context: string, heroInfo: any): Promise<string> {
    const response = await this.executeWithRetry(() => this.ai.models.generateContent({
        model: DEFAULT_MODEL,
        contents: `Genre: ${genre}. Field: ${label}. Context: ${context}. Short generation.`,
        config: {
            safetySettings: SAFETY_SETTINGS as any
        }
    }));
    return response.text || "";
  }

  async embedText(text: string, mode: 'local' | 'cloud' = 'cloud'): Promise<number[]> {
    if (!text || !text.trim()) return [];
    try {
      if (mode === 'cloud') {
        const result = await this.executeWithRetry(() => this.ai.models.embedContent({
          model: 'gemini-embedding-2-preview',
          contents: text,
        }));
        return result.embeddings?.[0]?.values || [];
      } else {
        // Use Local Embedding instead of Google API to save limits
        return await localEmbeddingService.embedTextLocal(text);
      }
    } catch (e) {
      console.warn("Embedding failed", e);
      return [];
    }
  }

  async summarizeStory(currentSummary: string, recentTurns: Turn[]): Promise<string> {
      const text = recentTurns.map(t => t.narrative).join("\n");
      const prompt = currentSummary 
          ? `Tóm tắt cốt truyện cũ:\n${currentSummary}\n\nDiễn biến mới:\n${text}\n\nHãy viết một bản tóm tắt mới bao gồm cả cốt truyện cũ và diễn biến mới một cách súc tích.`
          : `Hãy tóm tắt diễn biến sau một cách súc tích:\n${text}`;
          
      const response = await this.executeWithRetry(() => this.ai.models.generateContent({
          model: ARCHIVIST_MODEL, // Use Lite for summary
          contents: prompt,
          config: {
              temperature: 0.4,
              safetySettings: SAFETY_SETTINGS as any
          }
      }));
      return response.text || currentSummary;
  }
  
  async analyzeItem(itemName: string, context: string, genre: string): Promise<{description: string, type: string, rank: string, status?: string}> {
      const response = await this.executeWithRetry(() => this.ai.models.generateContent({
          model: DEFAULT_MODEL,
          contents: `Analyze: ${itemName}. JSON Output.`,
          config: { 
              responseMimeType: 'application/json',
              safetySettings: SAFETY_SETTINGS as any
          }
      }));
      return JSON.parse(response.text || "{}");
  }

  async generateWorldFromTitle(title: string, genre: string, heroInfo: any): Promise<WorldSettings> {
      const schema: Schema = {
          type: Type.OBJECT,
          properties: {
              worldContext: { type: Type.STRING },
              plotDirection: { type: Type.STRING },
              majorFactions: { type: Type.STRING },
              keyNpcs: { type: Type.STRING },
              openingStory: { type: Type.STRING },
              crossoverWorlds: { type: Type.STRING }
          },
          required: ["worldContext", "plotDirection", "majorFactions", "keyNpcs"]
      };

      const response = await this.executeWithRetry(() => this.ai.models.generateContent({
          model: DEFAULT_MODEL,
          contents: `Generate world from title: ${title}. JSON.`,
          config: { 
              responseMimeType: 'application/json',
              responseSchema: schema,
              temperature: 0.8,
              safetySettings: SAFETY_SETTINGS as any
          }
      }));
      return JSON.parse((response.text || "{}").replace(/```json\n?|```/g, '').trim());
  }
  
  // NEW: Manual Auto-Fill Wiki Entry
  async generateAbilityDescription(name: string, shortDescription: string, genre: string, worldContext: string): Promise<string> {
    const systemPrompt = `
      ROLE: Lore Master (Chuyên gia sáng tạo kỹ năng/năng lực).
      GENRE: ${genre}
      WORLD CONTEXT: ${worldContext}

      NHIỆM VỤ:
      Người chơi vừa tạo một năng lực mới cho nhân vật chính.
      Tên năng lực: "${name}"
      Mô tả ngắn: "${shortDescription}"

      Hãy viết một đoạn mô tả chi tiết (khoảng 3-5 câu) cho năng lực này.
      Mô tả cần bao gồm:
      - Cách thức hoạt động (visual effects, cảm giác khi sử dụng).
      - Điểm mạnh / Ứng dụng thực tế.
      - Điểm yếu / Giới hạn / Tiêu hao (mana, thể lực, thời gian hồi chiêu...).
      
      Văn phong phải cực kỳ ngầu, đậm chất tiểu thuyết ${genre}, và phù hợp với bối cảnh thế giới.
      CHỈ TRẢ VỀ ĐOẠN VĂN MÔ TẢ, KHÔNG THÊM BẤT KỲ LỜI BÌNH LUẬN NÀO KHÁC.
    `;

    try {
      const response = await this.executeWithRetry(() => this.ai.models.generateContent({
        model: CHRONOS_MODEL, // Dùng model nhanh cho việc này
        contents: { role: 'user', parts: [{ text: `Hãy viết mô tả chi tiết cho năng lực: ${name}` }] },
        config: {
          systemInstruction: systemPrompt,
          temperature: 0.7,
        }
      }));
      return response.text || shortDescription;
    } catch (e) {
      console.error("Ability Gen Error:", e);
      return shortDescription;
    }
  }

  async generateWikiEntry(
      name: string, 
      type: string, 
      context: string,
      isNSFW: boolean | undefined,
      nsfwIntensity: NSFWIntensity | undefined
  ): Promise<{description: string, appearance?: string, personality?: string, secrets?: string, status?: string}> {
      
      const detailInstruction = (isNSFW && nsfwIntensity === 'extreme') 
          ? "Yêu cầu miêu tả cực kỳ chi tiết, trần trụi về cơ thể và tính dục (Body/Anatomy). Tối thiểu 500 từ."
          : "Yêu cầu miêu tả chi tiết, sinh động, chuẩn phong cách văn học. Tối thiểu 600 từ.";

      const prompt = `
          ROLE: Wiki Generator.
          TASK: Create a detailed entry for "${name}" (Type: ${type}).
          CONTEXT: ${context}
          
          RULES:
          1. ${detailInstruction}
          2. Output JSON ONLY.
      `;

      const schema: Schema = {
          type: Type.OBJECT,
          properties: {
              description: { type: Type.STRING },
              appearance: { type: Type.STRING },
              personality: { type: Type.STRING },
              secrets: { type: Type.STRING },
              status: { type: Type.STRING }
          },
          required: ["description"]
      };

      try {
          const response = await this.executeWithRetry(() => this.ai.models.generateContent({
              model: DEFAULT_MODEL,
              contents: prompt,
              config: {
                  responseMimeType: 'application/json',
                  responseSchema: schema,
                  temperature: 0.85,
                  safetySettings: SAFETY_SETTINGS as any
              }
          }));
          return JSON.parse(response.text || "{}");
      } catch (e) {
          return { description: "Lỗi tạo thông tin." };
      }
  }
}

export const geminiService = new GeminiService();