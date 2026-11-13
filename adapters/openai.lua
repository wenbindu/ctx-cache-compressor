-- Adapter ABI v1. Pure Lua 5.3; shared by the Rust compressor and Bun Playground.
local M = { api_version = 1 }
local function optional(value)
    if value ~= json_null then return value end
end

function M.build_request(input, options)
    local body = {
        model = options.model,
        messages = input.messages,
        max_tokens = options.max_output_tokens,
        stream = input.stream,
    }
    if options.temperature ~= nil then body.temperature = options.temperature end
    if input.tools and #input.tools > 0 then body.tools = input.tools end
    return {
        path = "/chat/completions",
        headers = {},
        auth = { header = "authorization", prefix = "Bearer " },
        body = body,
    }
end

function M.parse_response(body)
    if optional(body.error) then error("provider returned an error") end
    local choice = assert(body.choices and body.choices[1], "missing choice")
    return { message = choice.message, finish_reason = choice.finish_reason, usage = body.usage }
end

-- The host parses SSE framing and JSON. Return a normalized delta for choice 0 only.
function M.parse_event(event)
    if event.done then return { done = true } end
    local body = event.data
    if optional(body.error) then error("provider stream returned an error") end
    local choice = body.choices and body.choices[1]
    if not choice then return {} end
    if choice.index and choice.index ~= 0 then return {} end
    local delta = choice.delta or {}
    return {
        text = optional(delta.content),
        reasoning = optional(delta.reasoning_content),
        tool_calls = optional(delta.tool_calls),
        finish_reason = optional(choice.finish_reason),
    }
end

return M
