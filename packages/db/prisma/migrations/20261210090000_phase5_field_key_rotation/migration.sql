-- ════════════════════════════════════════════════════════════════════
-- 欄位加密金鑰輪替
-- 問卷作答與關懷紀錄只能新增（append-only），但換金鑰時必須重新加密其中的密文。
-- 只放行同時符合以下條件的 UPDATE：
--   1. 交易內明確開啟 app.field_key_rotation（只有輪替腳本會設定，且只在該交易有效）
--   2. 除了指定的加密欄位，其他欄位完全不變
-- DELETE 與其他修改一律照舊拒絕。
-- ════════════════════════════════════════════════════════════════════
CREATE FUNCTION append_only_except_reencrypt() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
DECLARE
  enc_column text := TG_ARGV[0];
BEGIN
  IF TG_OP = 'UPDATE'
     AND current_setting('app.field_key_rotation', true) = 'on'
     AND (to_jsonb(NEW) - enc_column) = (to_jsonb(OLD) - enc_column) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION '% is append-only (% blocked)', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'insufficient_privilege';
END;
$$;

DROP TRIGGER questionnaire_response_append_only ON "questionnaire_response";
CREATE TRIGGER questionnaire_response_append_only BEFORE UPDATE OR DELETE ON "questionnaire_response"
  FOR EACH ROW EXECUTE FUNCTION append_only_except_reencrypt('answers_enc');

DROP TRIGGER care_contact_append_only ON "care_contact";
CREATE TRIGGER care_contact_append_only BEFORE UPDATE OR DELETE ON "care_contact"
  FOR EACH ROW EXECUTE FUNCTION append_only_except_reencrypt('note_enc');
