cask "klear" do
  arch arm: "arm64", intel: "x86_64"

  version "1.4.0"
  sha256 arm:   "1f4b2f66810453a016686f273b8b334a1b6c159fc42c58ab54e2018664aaaec2",
         intel: "f9da2743e265a28e29c4b502d4f4d62611c160d10e728d03e0bf48d4e8599bf5"

  url "https://github.com/dluci8441-a11y/Klear/releases/download/v#{version}/Klear-v#{version}-#{arch}.dmg"
  name "Klear"
  desc "Safe, reversible macOS cleaner and space organizer with zero permanent deletes"
  homepage "https://github.com/dluci8441-a11y/Klear"

  depends_on macos: ">= :monterey"

  app "Klear.app"

  zap trash: [
    "~/Library/Application Support/Klear",
    "~/Library/Caches/Klear",
    "~/Library/Preferences/com.klear.app.plist",
  ]

  caveats <<~EOS
    Klear community builds are ad-hoc signed rather than notarized with a paid Apple Developer ID.
    If macOS Gatekeeper blocks launch, remove the quarantine attribute once:
      xattr -dr com.apple.quarantine /Applications/Klear.app
  EOS
end
