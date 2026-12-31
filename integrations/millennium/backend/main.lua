local millennium = require("millennium")
local utils = require("utils")
local fs = require("fs")

-- No caller can supply a file path, command, or arbitrary file contents.
local function directory()
    local base = utils.getenv("LOCALAPPDATA")
    if not base or base == "" or fs.is_symlink(base) then return nil end
    local dir = base .. "\\Carryover"
    if fs.is_symlink(dir) or not fs.is_directory(dir) then return nil end
    return dir
end

local function read_snapshot(name, limit)
    local dir = directory()
    if not dir then return "" end
    local path = dir .. "\\" .. name
    if not fs.is_file(path) or fs.is_symlink(path) then return "" end
    local file = io.open(path, "rb")
    if not file then return "" end
    local ok, data = pcall(file.read, file, limit + 1)
    file:close()
    if not ok or not data or #data > limit then return "" end
    return data
end

---@ffi
---@return string
function readCarryoverStatus()
    local ok, data = pcall(read_snapshot, "steam-status.json", 512 * 1024)
    return ok and data or ""
end

---@ffi
---@return string
function readSteamSession()
    local ok, data = pcall(read_snapshot, "steam-session.json", 16384)
    return ok and data or ""
end

-- The wrapper uses UTC RFC3339 stamps. Compare whole UTC seconds without
-- relying on the machine's time zone or applying a daylight-saving offset.
local function utc(value)
    if type(value) ~= "string" then return nil end
    return value:match("^(%d%d%d%d%-%d%d%-%d%dT%d%d:%d%d:%d%d)Z$")
        or value:match("^(%d%d%d%d%-%d%d%-%d%dT%d%d:%d%d:%d%d)%.%d+Z$")
end

local function valid_request(id, answer)
    local json = require("json")
    local session = json.decode(readSteamSession())
    local p = session.prompt
    if type(p) ~= "table" or p.id ~= id or type(p.beforePlay) ~= "boolean" then return false end
    if p.kind == "conflict" and session.state == "conflict" then
        if answer ~= "skip" and answer ~= "local" and answer ~= "cloud" then return false end
    elseif p.beforePlay and ((p.kind == "lock" and session.state == "pending")
        or (p.kind == "syncError" and session.state == "error")) then
        if answer ~= "yes" and answer ~= "no" then return false end
    else return false end
    local now = os.time()
    local function stamp(t) return os.date("!%Y-%m-%dT%H:%M:%S", t) end
    local expires, updated = utc(p.expiresAt), utc(session.updatedAt)
    if not expires or not updated or expires <= stamp(now) or expires > stamp(now+122)
        or updated <= stamp(now-90) or updated > stamp(now+5) then return false end
    local app = session.appId
    if type(app) ~= "string" or not app:match("^[1-9]%d*$") or #app > 10 or tonumber(app) > 4294967295 then return false end
    local report = json.decode(readCarryoverStatus())
    if report.version ~= 1 or type(report.games) ~= "table" then return false end
    local matches = 0
    for _, game in ipairs(report.games) do
        local number = tonumber(game.appId)
        if number and number < 0 then number = number + 4294967296 end
        if number == tonumber(app) then
            if game.appId ~= app or type(game.gameId) ~= "string" or game.gameId == "" then return false end
            matches = matches + 1
        end
    end
    return matches == 1
end

local function answer_request(id, answer)
    if type(id) ~= "string" or #id ~= 36 or id:find("[^0-9a-f%-]") or id == "00000000-0000-0000-0000-000000000000"
        or not id:match("^........%-....%-....%-....%-............$")
        or select(2, id:gsub("%-", "")) ~= 4 then return false end
    local dir = directory()
    if not dir or not valid_request(id, answer) then return false end
    local path = dir .. "\\steam-answer-" .. id .. ".txt"
    local temp = path .. "." .. utils.uuid() .. ".tmp"
    if fs.exists(path) or fs.is_symlink(path) or fs.exists(temp) or fs.is_symlink(temp) then return false end
    local file = io.open(temp, "wb")
    if not file then return false end
    local ok, wrote = pcall(file.write, file, answer)
    local closed = file:close()
    local valid, still_open = pcall(valid_request, id, answer)
    if ok and wrote and closed and valid and still_open and directory() == dir
        and fs.is_file(temp) and not fs.is_symlink(temp) and not fs.exists(path) and not fs.is_symlink(path)
        and fs.rename(temp, path) then return true end
    if directory() == dir and not fs.is_symlink(temp) then fs.remove(temp) end
    return false
end

---@ffi
---@param id string
---@param answer string
---@return boolean
function answerSteamSession(id, answer)
    local ok, result = pcall(answer_request, id, answer)
    return ok and result == true
end

return {
    on_load = function() millennium.ready() end,
    on_unload = function() end,
}
