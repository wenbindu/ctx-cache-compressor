local M = { api_version = 1 }
local tool_blocks = {}

function M.build_request(input, options)
    tool_blocks = {}
    local system, messages = {}, {}
    for _, message in ipairs(input.messages) do
        if message.role == "system" then
            system[#system + 1] = { type = "text", text = message.content }
        elseif message.role == "tool" then
            messages[#messages + 1] = { role = "user", content = {
                { type = "tool_result", tool_use_id = message.tool_call_id, content = message.content or "" }
            } }
        else
            local content = {}
            if type(message.content) == "string" and message.content ~= "" then
                content[#content + 1] = { type = "text", text = message.content }
            end
            for _, call in ipairs(message.tool_calls or {}) do
                content[#content + 1] = {
                    type = "tool_use", id = call.id, name = call["function"].name,
                    input = json_decode(call["function"].arguments),
                }
            end
            messages[#messages + 1] = { role = message.role, content = content }
        end
    end
    local body = {
        model = options.model, messages = messages,
        max_tokens = options.max_output_tokens, stream = input.stream,
    }
    if #system > 0 then body.system = system end
    if options.temperature ~= nil then body.temperature = options.temperature end
    if input.tools and #input.tools > 0 then
        body.tools = {}
        for _, tool in ipairs(input.tools) do
            local f = tool["function"]
            body.tools[#body.tools + 1] = { name = f.name, description = f.description, input_schema = f.parameters }
        end
    end
    return {
        path = "/v1/messages", headers = { ["anthropic-version"] = "2023-06-01" },
        auth = { header = "x-api-key", prefix = "" }, body = body,
    }
end

local function finish(reason)
    if reason == "end_turn" or reason == "stop_sequence" then return "stop" end
    if reason == "tool_use" then return "tool_calls" end
    return reason
end

function M.parse_response(body)
    if body.type == "error" then error("provider returned an error") end
    local text, calls = {}, {}
    for _, block in ipairs(body.content or {}) do
        if block.type == "text" then text[#text + 1] = block.text end
        if block.type == "tool_use" then
            calls[#calls + 1] = { id = block.id, type = "function",
                ["function"] = { name = block.name, arguments = json_encode(block.input) } }
        end
    end
    local message = { role = "assistant", content = table.concat(text) }
    if #calls > 0 then message.tool_calls = calls end
    return { message = message, finish_reason = finish(body.stop_reason), usage = body.usage }
end

function M.parse_event(event)
    local body = event.data or {}
    if body.type == "error" then error("provider stream returned an error") end
    if body.type == "message_stop" then return { done = true } end
    if body.type == "message_delta" then return { finish_reason = finish(body.delta.stop_reason) } end
    if body.type == "content_block_start" and body.content_block.type == "tool_use" then
        local block = body.content_block
        tool_blocks[body.index] = { input = block.input, has_delta = false }
        return { tool_calls = {{ index = body.index, id = block.id, type = "function",
            ["function"] = { name = block.name, arguments = "" } }} }
    end
    if body.type == "content_block_start" and body.content_block.type == "text" then
        return { text = body.content_block.text }
    end
    if body.type == "content_block_stop" then
        local block = tool_blocks[body.index]
        tool_blocks[body.index] = nil
        if block and not block.has_delta then
            return { tool_calls = {{ index = body.index,
                ["function"] = { arguments = json_encode(block.input or json_decode("{}")) } }} }
        end
    end
    if body.type == "content_block_delta" then
        local delta = body.delta
        if delta.type == "text_delta" then return { text = delta.text } end
        if delta.type == "input_json_delta" then
            if tool_blocks[body.index] then tool_blocks[body.index].has_delta = true end
            return { tool_calls = {{ index = body.index,
                ["function"] = { arguments = delta.partial_json } }} }
        end
    end
    return {}
end

return M
