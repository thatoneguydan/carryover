local millennium = require("millennium")
local utils = require("utils")
local fs = require("fs")

-- A single read-only endpoint. The caller cannot supply a path or command.
local limit = 512 * 1024

local function read_snapshot()
    local base = utils.getenv("LOCALAPPDATA")
    if not base or base == "" then return "" end
    local path = base .. "\\Carryover\\steam-status.json"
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
    local ok, data = pcall(read_snapshot)
    return ok and data or ""
end

return {
    on_load = function() millennium.ready() end,
    on_unload = function() end,
}
