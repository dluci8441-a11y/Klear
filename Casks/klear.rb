cask "klear" do
  arch arm: "arm64", intel: "x86_64"

  version "1.2.0"
  sha256 arm:   "c7017b02c6db6cc9222e82629d3bb8b893251ebfc74749b15d701f6a1c7be9b2",
         intel: "da16cd58a20167f8abff53e9071279a95579df05834c69904bdfa98c7e53fe4b"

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
