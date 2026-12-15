cask "klear" do
  arch arm: "arm64", intel: "x86_64"

  version "1.7.1"
  sha256 arm:   "4118815aedd0bfae555dceba99a8b6b884371bbd44af63ecfc43ae843c36e63e",
         intel: "d8c8e68e58e0e39f045e8192c3154b205cb93e42f2cddcbb2b79c98ab5ffb5e3"

  url "https://github.com/dluci8441-a11y/Klear/releases/download/v#{version}/Klear-v#{version}-#{arch}.dmg"
  name "Klear"
  desc "Safe, reversible macOS cleaner and space organizer with zero permanent deletes"
  homepage "https://github.com/dluci8441-a11y/Klear"

  depends_on macos: ">= :monterey"

  app "Klear.app"

  zap trash: [
    "~/Library/Application Support/Klear",
    "~/Library/Logs/Klear",
    "~/Library/Caches/com.klear.app",
    "~/Library/WebKit/com.klear.app",
    "~/Library/Preferences/com.klear.app.plist",
    "~/Library/Saved Application State/com.klear.app.savedState",
  ]

  caveats <<~EOS
    Klear community builds are ad-hoc signed rather than notarized with a paid Apple Developer ID.
    If macOS Gatekeeper blocks launch, remove the quarantine attribute once:
      xattr -dr com.apple.quarantine /Applications/Klear.app
  EOS
end
